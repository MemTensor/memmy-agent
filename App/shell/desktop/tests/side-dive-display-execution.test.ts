import { afterEach, describe, expect, it, vi } from "vitest";
import type { SideDivePermissions } from "@memmy/desktop-interface";
import type { NativeControlsService } from "../src/main/native-controls-service.js";
import { defaults, type PanelState } from "../src/main/side-dive/contract.js";
import type { DesktopPictureLayout } from "../src/main/side-dive/desktop-picture.js";
import type { DesktopObservation } from "../src/main/side-dive/desktop-vision.js";
import type { DisplayCommand, DisplayHistory } from "../src/main/side-dive/display-command.js";
import { displayPort, dispatchSchema, type DesktopInput, type Receiver } from "../src/main/side-dive/display-input.js";
import { InterruptedDisplayRead, ModelError, type Request } from "../src/main/side-dive/model-protocol.js";
import { DisplayJournal, textBoxes, liveLabels } from "../src/main/side-dive/display-journal.js";
import { displayPlanner } from "../src/main/side-dive/display-planner.js";
import { voiceEvidence } from "../src/main/side-dive/diagnostics.js";
import { SideDiveMemory } from "../src/main/side-dive/memory.js";
import type { VoiceItem } from "../src/main/model-platform/qwen-live.js";
import { decodeDisplayCommand, displayMessages } from "../src/main/side-dive/display-command.js";
import { textIndex } from "../src/main/side-dive/display-journal.js";
import { shortcutHints } from "../src/main/side-dive/watch.js";
import { SideDiveSession } from "../src/main/side-dive/session.js";
import { pauseTime } from "../src/main/side-dive/panel-session.js";

const panels: SideDiveSession[] = [];
afterEach(() => { for (const panel of panels.splice(0)) panel.close(); });

const screenBounds = {
  1: [0, 0, 800, 600],
  2: [-800, -300, 800, 600],
} as const;

const receiver: Receiver = {
  ok: true, app: "org.example.fixture", name: "Fixture", pid: 17, launch: 121,
  executable: "/Applications/Fixture.app/Contents/MacOS/Fixture",
};
const owner = {
  serverUrl: "https://example.invalid", employeeId: "test", enterpriseId: "fixture", sessionId: "display-test",
};
const click = { op: "click", x: 100, y: 50 } as const;
const limited: SideDivePermissions = { helperAvailable: true, accessibility: "granted",
  controlStatus: "limited", screenRecording: "granted", microphone: "granted" };
const granted: SideDivePermissions = { ...limited, accessibility: "granted", controlStatus: undefined };
const image = (contents: string) => "data:image/jpeg;base64," + Buffer.from(contents).toString("base64");

// Deliberately invalid modifier returned by the negative scroll fixture.
type InvalidScroll = { op: "scroll"; x: number; y: number; dy: number; modifiers: readonly ["cmd"] };
type ModelReply = DisplayCommand | { op: "batch"; steps: unknown[]; verify?: boolean } | InvalidScroll | { op: "click"; labelRef: string } | { op: "answers" } | { op: "assess"; remaining: string[]; basis?: string[]; text?: string } | { op: "click"; at: "pointer" } | { op: "scroll"; x: number; y: number; direction: "up" | "down" | "left" | "right"; pixels?: number } | { type: "computer.hotkey"; name: "spotlight" } | { type: "computer.inspect" } | { type: "computer.click"; button: "left" } | ((request: Request) => DisplayCommand);
type Options = {
  memory?: SideDiveMemory;
  afterEncoding?(order: number): Promise<void>;
  screenRecordingDenied?: boolean;
  readControlPermissions?(): Promise<SideDivePermissions>;
  manageControlPermissions?(): Promise<unknown>;
  beforeInput?: Parameters<typeof displayPort>[0]["beforeInput"];
  nativeSession?: import("../src/main/side-dive/session.js").SessionOptions["nativeSession"];
  scopeReader?: import("../src/main/side-dive/task-brief.js").ScopeReader;
  steerSpeech?: import("../src/main/side-dive/voice-steering.js").ReadSteering;
  canvases?: import("../src/main/side-dive/canvas.js").CanvasPort;
  responseIDs?: string[];
  reviewDisplayResult?: boolean;
  prepareReview?: import("../src/main/side-dive/session.js").SessionOptions["prepareReview"];
  interpretDesktop?: import("../src/main/side-dive/session.js").SessionOptions["interpretDesktop"];
  readVisible?: DesktopObservation["readVisible"];
  shortcuts?: DesktopObservation["shortcuts"];
  controlHints?: DesktopObservation["controlHints"];
  editorBounds?: DesktopObservation["editorBounds"];
  avoidEditor?: Parameters<typeof displayPort>[0]["avoidEditor"];
  keyboardFocus?: (inputs: readonly DesktopInput[]) => DesktopObservation["keyboardFocus"];
  instructions?: string;
  locateScene?: import("../src/main/side-dive/speech-picture.js").PreparePicture;
  planSpeechPicture?: import("../src/main/side-dive/speech-picture.js").PreparePicture;
  navigate?: import("../src/main/side-dive/voice-navigation.js").ChooseNavigation;
  navigation?: "open_app" | "point"; cold?: boolean; unconfirmedLaunch?: boolean;
  cursorPosition?: [number, number]; inspectionScale?: number;
  launcherKind?: Receiver["launcherKind"]; launcherItems?: DesktopObservation["launcherItems"];
  currentDesktopInput?: (revision: number) => boolean;
  reviewLabel?: string; changeAfterHit?: boolean; uncertain?: boolean; afterPicture?: "missing" | "stale" };
type FixtureObservation = DesktopObservation & {
  unchanged(fresh: DesktopObservation, points: readonly (readonly [number, number])[]): boolean;
};

function fixture(replies: (ModelReply | ((request: Request) => { op: "click"; at: string }))[], options: Options = {}) {
  let selected: keyof typeof screenBounds = 1;
  let generation = 3;
  let revision = 0;
  let inputRevision = 8;
  const lookups: boolean[] = [];
  let afterMs: number | undefined;
  let rendered = "Initial view";
  let layout: DesktopPictureLayout | undefined;
  const requests: Request[] = [];
  const wireMessages: unknown[] = [];
  const states: PanelState[] = [];
  const peeks: number[] = [];
  const inputs: DesktopInput[] = [];
  const next = vi.fn(async (_signal: AbortSignal, _trace: string, displayID?: number, inspect = false): Promise<FixtureObservation | undefined> => {
    lookups.push(inspect);
    if (options.afterPicture === "missing" && inputs.length) return undefined;
    if ((displayID === 1 || displayID === 2) && selected !== displayID) {
      selected = displayID;
      peeks.push(displayID);
      generation++;
    }
    const captureTime = ++revision * 100;
    const mainCaptureTime = options.afterPicture === "stale" && afterMs != null ? afterMs - 10 : captureTime;
    const scale = inspect ? options.inspectionScale ?? 1 : 1;
    const width = 400 * scale, height = 300 * scale;
    const at: DesktopPictureLayout = {
      cursorDisplayID: options.cursorPosition ? selected : undefined, cursorPosition: options.cursorPosition,
      activeDisplayID: selected, generation, revision, captureTime, size: [width + 88, height],
      displays: [
        { displayID: selected, bounds: screenBounds[selected], imageRect: [0, 0, width, height],
          role: "main", available: true, captureTime: mainCaptureTime },
        { displayID: 1, bounds: screenBounds[1], imageRect: [width + 8, 0, 80, 60],
          role: "thumbnail", available: true, captureTime },
        { displayID: 2, bounds: screenBounds[2], imageRect: [width + 8, 68, 80, 60],
          role: "thumbnail", available: true, captureTime },
      ],
    };
    layout = at;
    const currentLayout = () => layout?.generation === at.generation && layout.activeDisplayID === at.activeDisplayID
      ? layout : undefined;
    const pixels = image(`Display ${selected}: ${rendered}`);
    return {
      layout: at, inspection: inspect, launcherItems: options.launcherItems, boundary: { inputRevision, keysDown: false, buttonsDown: false }, image: pixels,
      current: () => currentLayout() != null, currentLayout,
      readVisible: options.readVisible, shortcuts: options.shortcuts,
      editorBounds: options.editorBounds, keyboardFocus: options.keyboardFocus?.(inputs), controlHints: options.controlHints,
      unchanged: (fresh) => fresh.image === pixels,
    };
  });
  const nativeTarget: Receiver = options.cold ? { ok: true, unlaunched: true, app: receiver.app,
    executable: receiver.executable, name: receiver.name } : receiver;
  const desktopTarget = vi.fn(async (_input: DesktopInput): Promise<Receiver | {ok:false; reason:string} | undefined> => {
    if (options.changeAfterHit) inputRevision++;
    if (nativeTarget.unlaunched) return nativeTarget;
    return { ...nativeTarget, label: options.reviewLabel, launcherKind: options.launcherKind };
  });
  const desktopInput = vi.fn(async (input: DesktopInput): Promise<ReturnType<typeof dispatchSchema.parse>> => {
    inputs.push(input);
    if (options.uncertain) return { ok: false as const, dispatch: "uncertain" as const, reason: "no_receipt" };
    if (input.action === "open_app" && !options.unconfirmedLaunch) {
      rendered = "Fixture in front";
      afterMs = revision * 100 + 10;
      return { ok: true as const, dispatch: "sent" as const, afterMs, foreground: true as const };
    }
    if (input.action === "scroll") rendered = "Scrolled to the focused text field";
    if (input.action === "type") rendered = `Field contains ${input.text}`;
    afterMs = revision * 100 + 10;
    return { ok: true as const, dispatch: "sent" as const, afterMs };
  });
  const controls: Pick<NativeControlsService, "withSideDiveReceiver"> = {
    async withSideDiveReceiver(access, target, current, signal, invoke) {
      expect(access).toMatchObject(owner);
      expect(access.turnId).toBeTruthy();
      expect(target).toMatchObject(nativeTarget);
      expect(current()).toBe(true);
      expect(signal.aborted).toBe(false);
      return invoke();
    },
  };
  const appTrace = vi.fn();
  const display = displayPort({
    owner, next, feed: { desktopTarget, desktopInput, appTrace, currentDesktopInput: options.currentDesktopInput }, controls,
    followForeground(id, origin) {
      if (origin.current() && (id === 1 || id === 2) && id !== selected) {
        selected = id;
        generation++;
        layout = undefined;
      }
    },
    current: () => true, beforeInput: options.beforeInput ?? vi.fn(), avoidEditor: options.avoidEditor,
  });
  const forbidden = (operation: string) => vi.fn(() => { throw Error(`Display path attempted ${operation}`); });
  const windowCalls = {
    active: forbidden("active app"), probe: forbidden("window permission probe"),
    referenceWindow: forbidden("reference window"), watch: forbidden("window observation"),
    sample: forbidden("window bitmap"),
  };
  const model = displayPlanner(async () => ({
    async *stream(messages) {
      wireMessages.push(options.memory ? JSON.parse(JSON.stringify(messages)) : messages);
      if (options.afterEncoding) await options.afterEncoding(wireMessages.length);
      const reply = replies.shift();
      if (!reply) throw Error("Unexpected model turn");
      const command = typeof reply === "function" ? reply(requests.at(-1)!) : reply;
      yield { text: JSON.stringify(command) + "\n", responseID: options.responseIDs?.shift() };
    },
  }));
  const feed: import("../src/main/side-dive/watch.js").ScreenFeed = {
    ...windowCalls, screenRecordingDenied: options.screenRecordingDenied, clear() {},
  };
  const panel = new SideDiveSession({
    memory: options.memory,
    readControlPermissions: options.readControlPermissions,
    manageControlPermissions: options.manageControlPermissions,
    nativeSession: options.nativeSession,
    scopeReader: options.scopeReader, steerSpeech: options.steerSpeech,
    interpretDesktop: options.interpretDesktop, prepareReview: options.prepareReview,
    locateScene: options.locateScene, planSpeechPicture: options.planSpeechPicture,
    chooseNavigation: options.navigate ?? (async () => ({ mode: options.navigation ?? "point", target: "Fixture" })),
    display, canvases: options.canvases, reviewDisplayResult: options.reviewDisplayResult, feed,
    preferences: () => ({ ...defaults, instructions: options.instructions ?? "" }), en: true, draw() {},
    changed(state) { states.push({ ...state }); },
    async *plan(request, signal, withdraw) {
      requests.push(request);
      yield* model(request, signal, withdraw);
    },
  });
  panels.push(panel);
  const expectDisplayOnly = () => {
    expect(panel).not.toHaveProperty("execute");
    for (const call of Object.values(windowCalls)) expect(call).not.toHaveBeenCalled();
    expect(wireMessages.length).toBeGreaterThan(0);
    expect(requests.every(r => r.desktop && !r.view && r.displayHistory)).toBe(true);
  };
  return { panel, display, requests, wireMessages, states, peeks, inputs, desktopTarget, desktopInput, appTrace, controls, expectDisplayOnly, lookups, next,
    repaint(value: string) { rendered = value; },
    userInput(notify = false) {
      inputRevision++;
      if (notify) {
        feed.input = { kind: "motion", edge: "move", inputRevision, keysDown: false,
          buttonsDown: false, inputAt: 1, motionAt: 1 };
        panel.input("motion", feed.input);
      }
    } };
}

describe("SideDive live speech through the display ledger", () => {
  it.each(["late", "unavailable", "expired", "known"] as const)(
    "checks a clarification only if the request missed new evidence (%s)", async when => {
      const life = new AbortController();
      const search = vi.fn(async () => when === "unavailable" ? [] : ["reference 4459"]);
      const memory = new SideDiveMemory({ lifetime: life.signal, search, add: vi.fn(async () => {}) });
      if (when === "known") {
        memory.preload();
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      const ui = fixture([{ op: "ask", text: "Which code?" },
        { op: "assess", remaining: [], text: "The reference is 4459.", basis: ["view"] }], {
          memory, reviewDisplayResult: true,
          async afterEncoding(n) {
            if (n !== 1) return;
            await new Promise<void>(resolve => setImmediate(resolve));
            if (when === "expired") life.abort();
          },
        });
      await ui.panel.submit("What was my code?");
      expect(ui.inputs).toEqual([]);
      if (when === "late") {
        expect(ui.requests.map(r => r.displayReview?.proposal.op)).toEqual([undefined, "ask"]);
        expect(JSON.stringify(ui.wireMessages[0])).not.toContain("4459");
        expect(JSON.stringify(ui.wireMessages[1])).toContain("4459");
        expect(ui.panel.state.phase).toBe("done");
      } else {
        expect(ui.requests).toHaveLength(1);
        expect(ui.panel.state.phase).toBe("waiting");
      }
      memory.dispose();
    });

  it("uses late recall on the next normal observation without replaying an input", async () => {
    const add = vi.fn(async () => {});
    const search = vi.fn(async () => ["historical code 4012"]);
    const memory = new SideDiveMemory({ lifetime: new AbortController().signal, search, add });
    const ui = fixture([{ op: "click", x: 140, y: 64 },
      { op: "done", basis: ["click"], text: "Checked" }], { memory });
    const next = ui.next.getMockImplementation()!;
    ui.next.mockImplementationOnce(next).mockImplementationOnce(async (...args) => {
      await new Promise<void>(resolve => setImmediate(resolve));
      return next(...args);
    });
    await ui.panel.submit("Click the marker");
    expect(ui.wireMessages).toHaveLength(2);
    expect(JSON.stringify(ui.wireMessages[0])).not.toContain("historical code 4012");
    expect(JSON.stringify(ui.wireMessages[1])).toContain("historical code 4012");
    expect(ui.inputs).toHaveLength(1);
    expect(search).toHaveBeenCalledOnce();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(add).toHaveBeenCalledOnce();
    memory.dispose();
  });
  it.each([false, true])("uses ready memory only on natural planner requests and stores the user's words (voice=%s)", async fromVoice => {
    const add = vi.fn(async () => {});
    const search = vi.fn(async () => ["historical code 8732"]);
    const memory = new SideDiveMemory({ lifetime: new AbortController().signal, search, add });
    const ui = fixture([{ op: "done", basis: ["view"], text: "Checked" }], { memory });
    const next = ui.next.getMockImplementation()!;
    ui.next.mockImplementationOnce(async (...args) => {
      await new Promise<void>(resolve => setImmediate(resolve));
      return next(...args);
    });
    const text = "Check my usual code";
    if (fromVoice) await say(ui).end(text);
    else await ui.panel.submit(text);
    expect(JSON.stringify(ui.wireMessages)).toContain("historical code 8732");
    expect(ui.requests[0].instruction).toBe(text);
    expect(search).toHaveBeenCalledOnce();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(add).toHaveBeenCalledExactlyOnceWith(ui.requests[0].submissionID, text, false, expect.any(AbortSignal));
    expect(ui.requests[0].readMemory?.()).toBeUndefined();
    memory.dispose();
  });
  it("does not wait for a hung search or add and never records a request for clarification", async () => {
    const add = vi.fn(() => new Promise<void>(() => {}));
    const search = vi.fn(() => new Promise<string[]>(() => {}));
    const memory = new SideDiveMemory({ lifetime: new AbortController().signal, search, add });
    const ui = fixture([{ op: "done", basis: ["view"], text: "Checked" },
      { op: "ask", text: "Which item?" }], { memory });
    await ui.panel.submit("Check the picture");
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(add).toHaveBeenCalledOnce();
    await ui.panel.submit("Find it");
    expect(ui.panel.state.phase).toBe("waiting");
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(ui.requests).toHaveLength(2);
    expect(add).toHaveBeenCalledOnce();
    memory.dispose();
  });
  it.each([true, false])("distinguishes permission denial from loss of the initial frame in both input modes (denied=%s)", async denied => {
    const ui = fixture([], { screenRecordingDenied: denied });
    const expected = denied ? "record the screen" : "Unable to capture the desktop";
    ui.panel.listening(true);
    ui.panel.listening(false, "desktopUnavailable");
    expect(ui.panel.state.caption).toContain(expected);
    ui.next.mockResolvedValue(undefined);
    await ui.panel.submit("Describe the desktop");
    expect(ui.next).toHaveBeenCalled();
    expect(ui.panel.state.caption).toContain(expected);
    expect(ui.requests).toHaveLength(0);
    expect(ui.inputs).toHaveLength(0);
  });
  it.each(["microphone", "speech", "desktopUnavailable"] as const)(
    "clears only the prior listener fault on recovery from %s", reason => {
      const { panel } = fixture([]);
      panel.listening(false, reason);
      expect(panel.state.phase).toBe("error");
      expect(panel.state.caption).not.toBe("");
      panel.listening(true);
      expect(panel.state).toMatchObject({ phase: "ready", caption: "", listening: true });
      panel.listening(false, reason);
      panel.stop("task");
      const status = panel.state.caption;
      panel.listening(true);
      expect(panel.state.caption).toBe(status);
    });

  function say(ui: ReturnType<typeof fixture>) {
    const item: VoiceItem = { channel: "test", utterance: 1, observedAtMs: Date.now() };
    const session = new AbortController();
    const speech = new AbortController();
    ui.panel.listening(true);
    const update = (text: string) => ui.panel.voiceDraft({ text, stable: 0, item, signal: speech.signal }, session.signal);
    const end = (text: string) => {
      speech.abort();
      item.transcript = text;
      voiceEvidence.set(session.signal, { items: [item], transcript: text });
      return ui.panel.submit(text, true, undefined, undefined, session.signal);
    };
    return { update, speech, session, end };
  }

  afterEach(() => vi.useRealTimers());

  it.each(["no text", "name only", "revision", "withdrawn", "stopped", "changed", "takeover", "denied",
    "busy", "click", "retracted", "cancel at hit", "uncertain", "no audio", "preceding", "no scope", "audio resumed", "onset at hit"])(
    "uses a live acoustic choice for positioning only, with normal input checks (%s)", async mode => {
      vi.useFakeTimers();
      const life = new AbortController(), speech = new AbortController();
      const item: VoiceItem = { channel: "voice", utterance: 1, observedAtMs: 0,
        offersScope: mode === "no scope" ? undefined : true };
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      const action = "move" as const;
      const contact = vi.fn(async (read: () => Buffer | undefined) => {
        if (!read()) return;
        await pending;
        return { action, x: 50, y: 70 };
      });
      const ui = fixture([], {
        navigate: async () => ({ mode: "listen" }), cursorPosition: [580, 400],
        uncertain: mode === "uncertain", planSpeechPicture: async () => undefined,
        locateScene: async (_frame, _id, signal, offer) => {
          offer?.(contact);
          // An unresolved object list must never block the microphone.
          await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
          return undefined;
        },
      });
      let revision = 0;
      const update = (text: string) => ui.panel.voiceDraft({
        item, text, stable: 0, signal: speech.signal, onset: { at: revision, current: () => revision }, prefixAudio: () => mode === "no audio" ? undefined : Buffer.alloc(1024),
        ...(mode === "preceding" && { preceding: [{ utterance: 0, transcript: "Write this down" }] }),
      }, life.signal);
      ui.panel.listening(true);
      update(mode === "name only" ? "the orange circle" : "");
      await vi.advanceTimersByTimeAsync(1);
      if (mode === "revision") update("use the other one");
      if (mode === "audio resumed") revision++;
      if (mode === "onset at hit") ui.desktopTarget.mockImplementationOnce(async () => { revision++; return receiver; });
      if (mode === "retracted") { update("cancel"); update(""); }
      if (mode === "withdrawn") { item.withdrawn = true; ui.panel.prepareSpeech(item, life.signal); }
      if (mode === "stopped") { item.stoppedAtMs = Date.now(); speech.abort(); }
      if (mode === "changed") ui.repaint("new surface");
      if (mode === "takeover") ui.userInput(true);
      if (mode === "busy") life.abort();
      if (mode === "denied") ui.desktopTarget.mockResolvedValueOnce({ ok: false, reason: "access_denied" });
      if (mode === "cancel at hit") ui.desktopTarget.mockImplementationOnce(async () => { update("cancel"); return receiver; });
      release();
      await vi.advanceTimersByTimeAsync(300);
      const expected = ["click", "no text", "name only", "uncertain"].includes(mode);
      expect(ui.inputs.map(i => i.action)).toEqual(expected ? ["move"] : []);
      expect(ui.requests).toHaveLength(0);
      if (expected) expect(ui.inputs[0]).toMatchObject({ x: 100, y: 140, inputRevision: 8 });
      if (mode === "cancel at hit" || mode === "onset at hit") expect(ui.desktopTarget).toHaveBeenCalledOnce();
      ui.panel.stop();
    });
  it.each(["click", "drag", "already there", "listen", "no match", "wrong operation", "different draft", "confirmation",
    "denied", "withdrawn before hit", "rewrite at hit", "takeover at hit", "new audio at hit", "early delegation", "pending receipt",
    "uncertain", "cancel", "correction", "withdrawn", "takeover", "changed pixels", "moved pointer",
    "stale image", "missing image", "different action", "receiver denied", "receiver changed",
    "origin only", "origin from another snapshot", "origin without approach"] as const)(
    "keeps an independent approach separate from pressing and checks the handoff (%s)", async mode => {
      vi.useFakeTimers();
      const life = new AbortController(), speech = new AbortController();
      const item: VoiceItem = { channel: "voice", utterance: 1, observedAtMs: 0, offersScope: true };
      const action = mode === "click" ? "click" : "drag";
      const originOnly = mode === "origin only" || mode === "origin from another snapshot" || mode === "origin without approach";
      const words = originOnly ? "Drag the circle" : action === "click" ? "Click the circle" : "Drag the circle to the triangle";
      const command: DisplayCommand = action === "click" || mode === "wrong operation"
        ? { op: "click", x: 50, y: 70 }
        : { op: "drag", from: [50, 70], to: [240, 170], ...(mode === "confirmation" && { confirm: "Confirm" }) };
      let release!: () => void;
      const pause = new Promise<void>(r => { release = r; });
      const match = vi.fn(async (text: string) => {
        if (mode === "early delegation") await pause;
        if (mode === "no match") return;
        if (originOnly) return { words: text, origin: [50, 70] as const, result: {} };
        return { words: mode === "different draft" ? "Click the square" : text,
          result: { displayCommand: command, responseID: "matched" } };
      });
      const read = vi.fn();
      const options: Options = {
        cursorPosition: mode === "already there" ? [101, 140] : [580, 400],
        reviewDisplayResult: mode === "click" || mode === "drag",
        afterPicture: mode === "missing image" ? "missing" : mode === "stale image" ? "stale" : undefined,
        uncertain: mode === "uncertain",
        scopeReader: Object.assign(async () => undefined, {
          classify: async () => ({ kind: "direct" as const, recipient: "assistant" as const, singleInput: action as "click" | "drag" }),
        }),
        navigate: async value => mode === "listen" || mode === "origin without approach" || value.text !== words
          ? { mode: "listen" } : { mode: "approach", action, target: "circle",
            reviewed: mode === "origin from another snapshot" ? "Drag the circle to the square" : value.text },
        planSpeechPicture: async () => undefined,
        locateScene: async () => Object.assign(async function* () { read(); }, { match }),
      };
      const ui = fixture([{ op: "done", basis: [options.reviewDisplayResult ? action : "view"], text: "Checked" }], options);
      const access = vi.spyOn(ui.controls, "withSideDiveReceiver");
      const deliver = ui.desktopInput.getMockImplementation()!;
      ui.desktopInput.mockImplementation(async input => {
        const result = await deliver(input);
        if (input.action === "move" && result.dispatch === "sent") {
          // Publish the actual global hotspot only on subsequent captures.
          if (mode === "pending receipt") await pause;
          options.cursorPosition = [input.x!, input.y!];
        }
        return result;
      });
      let audio = 0;
      const update = (text: string) =>
        ui.panel.voiceDraft({ item, text, stable: 0, signal: speech.signal, onset: { at: audio, current: () => audio } }, life.signal);
      if (mode === "denied") ui.desktopTarget.mockResolvedValueOnce({ ok: false, reason: "access_denied" });
      if (mode === "withdrawn before hit" || mode === "rewrite at hit" || mode === "takeover at hit" || mode === "new audio at hit")
        ui.desktopTarget.mockImplementationOnce(async () => {
          if (mode === "rewrite at hit") update(words + " actually don't");
          else if (mode === "takeover at hit") ui.userInput(true);
          else if (mode === "new audio at hit") audio++;
          else { item.withdrawn = true; ui.panel.prepareSpeech(item, life.signal); }
          return receiver;
        });
      ui.panel.listening(true);
      update(words);
      await vi.advanceTimersByTimeAsync(250);
      const actions = () => ui.inputs.map(v => v.action);
      if (["already there", "listen", "no match", "wrong operation", "different draft", "confirmation",
        "origin from another snapshot", "origin without approach",
        "denied", "withdrawn before hit", "rewrite at hit", "takeover at hit", "new audio at hit"].includes(mode)) {
        expect(actions()).toEqual([]);
        if (originOnly) expect(match).toHaveBeenCalledOnce();
        if (["denied", "withdrawn before hit", "rewrite at hit", "takeover at hit", "new audio at hit"].includes(mode))
          expect(ui.desktopTarget).toHaveBeenCalledOnce();
        else expect(ui.desktopTarget).not.toHaveBeenCalled();
        return;
      }
      expect(match).toHaveBeenCalledOnce();
      expect(ui.requests).toHaveLength(0);
      if (mode === "early delegation") expect(actions()).toEqual([]);
      else {
        expect(actions()).toEqual(["move"]);
        expect(ui.inputs[0]).toMatchObject({ x: 100, y: 140, inputRevision: 8 });
        expect(access).toHaveBeenCalledOnce();
      }
      if (mode === "takeover") ui.userInput(true);
      if (mode === "moved pointer") options.cursorPosition = [510, 120];
      if (mode === "changed pixels") ui.repaint("A different target appeared on hover");
      if (mode === "receiver denied") ui.desktopTarget.mockResolvedValueOnce({ ok: false, reason: "access_denied" });
      if (mode === "receiver changed") ui.desktopTarget.mockResolvedValueOnce({ ...receiver, pid: 18 });
      const final = mode === "correction" ? "Actually just show me the triangle" : originOnly ? words + " to the triangle" : words;
      item.stoppedAtMs = Date.now();
      ui.panel.prepareSpeech(item, life.signal);
      speech.abort();
      item.transcript = final;
      ui.panel.prepareSpeech(item, life.signal);
      await vi.advanceTimersByTimeAsync(80);
      expect(ui.inputs.every(input => input.action === "move")).toBe(true);
      if (mode === "cancel") {
        item.outcome = "stop";
        ui.panel.prepareSpeech(item, life.signal);
        await vi.advanceTimersByTimeAsync(500);
        expect(actions()).toEqual(["move"]);
        expect(ui.desktopTarget).toHaveBeenCalledOnce();
        return;
      }
      if (mode === "withdrawn") item.withdrawn = true;
      item.singleInput = mode === "different action" ? "click" : action;
      item.outcome = "delegate";
      ui.panel.prepareSpeech(item, life.signal);
      voiceEvidence.set(life.signal, { items: [item], transcript: final });
      const run = ui.panel.submit(final, true, undefined, undefined, life.signal);
      await vi.advanceTimersByTimeAsync(30);
      if (mode === "pending receipt") {
        expect(ui.requests).toHaveLength(0);
        expect(ui.desktopTarget).toHaveBeenCalledOnce();
      }
      release();
      await vi.advanceTimersByTimeAsync(2000);
      await run;
      if (mode === "early delegation") {
        expect(ui.inputs.some(input => input.action === "move")).toBe(false);
        expect(ui.inputs.length).toBeLessThanOrEqual(1);
        return;
      }
      if (mode !== "click" && mode !== "drag" && mode !== "pending receipt") {
        expect(actions()).toEqual(["move"]);
        if (originOnly) {
          expect(ui.desktopTarget).toHaveBeenCalledOnce();
          expect(access).toHaveBeenCalledOnce();
          expect(ui.requests[0].displayReceipts).toEqual({ move: 1 });
          expect(ui.requests[0].instruction).toBe(final);
        }
        if (mode === "uncertain") {
          expect(ui.requests).toHaveLength(0);
          expect(ui.panel.state.phase).toBe("error");
        }
        if (mode === "receiver denied") expect(ui.desktopTarget).toHaveBeenCalledTimes(2);
        if (mode === "receiver changed") {
          expect(ui.desktopTarget).toHaveBeenCalledTimes(2);
          expect(access).toHaveBeenCalledOnce();
          expect(ui.requests).toHaveLength(1);
          expect(ui.requests[0].displayHistory?.at(-1)).toMatchObject({
            result: "not_sent", reason: "pointer_receiver_changed",
          });
          expect(ui.requests[0].displayReceipts).toEqual({ move: 1 });
          expect(ui.panel.state.phase).toBe("done");
        }
        return;
      }
      expect(actions()).toEqual(["move", action]);
      expect(ui.inputs[1]).toMatchObject({ x: 100, y: 140, inputRevision: 8,
        ...(action === "drag" && { toX: 480, toY: 340 }) });
      expect(ui.inputs[1].revision).toBeGreaterThan(ui.inputs[0].revision);
      expect(ui.desktopTarget.mock.calls.map(([input]) => input.action)).toEqual(["move", action]);
      expect(access).toHaveBeenCalledTimes(2);
      expect(access.mock.calls[0][0].turnId).not.toBe(access.mock.calls[1][0].turnId);
      expect(read).not.toHaveBeenCalled();
      if (options.reviewDisplayResult) {
        // The move is a real receipt, but only the intended gesture triggers a review.
        expect(ui.requests.map(request => request.displayReview?.proposal.op)).toEqual(["verify"]);
        expect(ui.requests[0].freshVisual).toBe(true);
        expect(ui.panel.state.phase).toBe("done");
      }
      expect(ui.requests).toHaveLength(1);
      expect(ui.requests[0].displayHistory).toMatchObject([
        { command: { op: "move" }, result: "sent", receipt: 1 },
        { command: { op: action }, result: "sent", receipt: 2 },
      ]);
      expect(ui.requests[0].displayReceipts).toEqual({ move: 1, [action]: 1 });
    });

  it.each(["click", "move", "drag", "no hint", "wrong action", "correction", "negation", "question",
    "short delegation", "withdrawn", "failed ASR", "no match", "match failed", "manual", "repaint",
    "expired", "menu", "prior speech", "legacy microphone", "late revision", "extended name", "duplicate response"] as const)(
    "matches an unfinished draft but uses only a confirmed current prediction (%s)", async mode => {
      vi.useFakeTimers();
      const life = new AbortController(), speech = new AbortController();
      const item: VoiceItem = { channel: "voice", utterance: 1, observedAtMs: 0,
        offersScope: mode === "legacy microphone" ? undefined : true };
      const op: "move" | "drag" | "click" = mode === "move" || mode === "drag" ? mode : "click";
      const words = op === "drag" ? "Drag the circle to the triangle" :
        op === "move" ? "Hover over the triangle" : "Click the triangle";
      const partial = mode === "extended name" ? words.slice(0, -3) : words;
      const command: DisplayCommand = op === "drag" ? { op, from: [50, 70], to: [240, 170] } : { op, x: 240, y: 170 };
      const classify = vi.fn(async () => ({ kind: "direct" as const, recipient: "assistant" as const, singleInput: op }));
      const read = vi.fn();
      let release!: () => void;
      const late = new Promise<void>(r => { release = r; });
      const match = vi.fn(async (text: string, _signal: AbortSignal) => {
        if (mode === "match failed") throw new Error("visual reader unavailable");
        if (mode === "no match") return;
        if (text === "Click the cir") {
          // Simulate a provider that completes after cancellation.
          await late;
          return { words: text, result: { displayCommand: click } };
        }
        return { words: text, result: { displayCommand: command, responseID: "candidate", tokens: 42 } };
      });
      const replay = mode === "duplicate response";
      const ui = fixture(replay ? [click] : [{ op: "done", text: "Checked", basis: ["view"] }], {
        responseIDs: replay ? ["candidate"] : undefined,
        scopeReader: Object.assign(async () => undefined, { classify }),
        navigate: async () => ({ mode: "listen" }),
        planSpeechPicture: async () => undefined,
        locateScene: async () => Object.assign(async function* () { read(); }, { match }),
      });
      ui.panel.listening(true);
      const draft = (text: string) => ui.panel.voiceDraft({ item, text, stable: 0, signal: speech.signal,
        previous: mode === "prior speech" ? [{ ...item, utterance: 0, transcript: "He said" }] : undefined,
      }, life.signal);
      if (mode === "late revision") {
        draft("Click the cir");
        await vi.advanceTimersByTimeAsync(150);
        expect(match).toHaveBeenCalledOnce();
      } else {
        draft(words.slice(0, 5));
        await vi.advanceTimersByTimeAsync(25);
        expect(match).not.toHaveBeenCalled();
      }
      draft(partial);
      await vi.advanceTimersByTimeAsync(150);
      if (mode === "prior speech" || mode === "legacy microphone") {
        expect(match).not.toHaveBeenCalled();
        expect(ui.desktopTarget).not.toHaveBeenCalled();
        return;
      }
      expect(match.mock.calls.map(([text]) => text)).toEqual(
        mode === "late revision" ? ["Click the cir", partial] : [partial]);
      if (mode === "late revision") {
        expect(match.mock.calls[0][1].aborted).toBe(true);
        release();
        await vi.advanceTimersByTimeAsync(5);
      }
      expect(item.transcript).toBeUndefined();
      expect(read).not.toHaveBeenCalled();
      expect(ui.desktopTarget).not.toHaveBeenCalled();
      if (mode === "expired") await vi.advanceTimersByTimeAsync(6100);
      if (mode === "menu") { ui.panel.menu(true); ui.panel.menu(false); }
      const final = mode === "correction" ? "Click the circle" : mode === "negation" ? words + " actually don't" :
        mode === "question" ? words + "?" : mode === "drag" ? words + "。" : mode === "move" ? words + "." : words;
      item.stoppedAtMs = Date.now();
      ui.panel.prepareSpeech(item, life.signal);
      speech.abort();
      if (mode === "failed ASR") item.failed = true;
      else item.transcript = final;
      ui.panel.prepareSpeech(item, life.signal);
      await vi.advanceTimersByTimeAsync(100);
      // Neither a successful prediction nor the completed transcript is a grant.
      expect(ui.desktopTarget).not.toHaveBeenCalled();
      expect(ui.inputs).toEqual([]);
      if (mode === "withdrawn") item.withdrawn = true;
      item.singleInput = mode === "no hint" ? undefined : mode === "wrong action" ? "drag" : op;
      item.outcome = "delegate";
      ui.panel.prepareSpeech(item, life.signal);
      if (mode === "manual") ui.userInput(true);
      if (mode === "repaint") ui.repaint("Another window");
      voiceEvidence.set(life.signal, { items: [item], transcript: item.transcript });
      const run = ui.panel.submit(mode === "short delegation" ? "Click" : final, true, undefined, undefined, life.signal);
      await vi.advanceTimersByTimeAsync(500);
      if (mode === "manual") expect(ui.desktopTarget).not.toHaveBeenCalled();
      await run;
      const accepted = replay || ["click", "move", "drag", "late revision"].includes(mode);
      expect(ui.inputs.map(input => input.action)).toEqual(accepted ? [op] : []);
      if (accepted) {
        if (replay) {
          expect(ui.requests).toHaveLength(1);
          expect(ui.panel.state.phase).not.toBe("done");
          expect(ui.panel.state.usage).toBe(42);
        }
        expect(read).not.toHaveBeenCalled();
        expect(classify).not.toHaveBeenCalled();
        expect(ui.inputs[0]).toMatchObject(op === "drag"
          ? { x: 100, y: 140, toX: 480, toY: 340 } : { x: 480, y: 340 });
      }
    });

  it.each(["fresh", "expired", "superseded", "late", "failure", "takeover", "withdrawn", "changed pixels"] as const)(
    "prepares only a local frame during voice delegation (%s)", async mode => {
      vi.useFakeTimers();
      const life = new AbortController(), speech = new AbortController();
      const text = "Select the left tab";
      const item: VoiceItem = { channel: "voice", utterance: 1, observedAtMs: 0, offersScope: true };
      const classify = vi.fn(async () => ({ kind: "direct" as const, recipient: "assistant" as const, singleInput: "click" as const }));
      const ui = fixture([{ op: "done", text: "Checked", basis: ["view"] }], {
        navigate: async () => ({ mode: "listen" }),
        scopeReader: Object.assign(async () => undefined, { classify }),
        planSpeechPicture: async () => undefined,
        locateScene: async () => Object.assign(async function* () { throw Error("unexpected resolve"); }, {
          match: async () => ({ words: text, result: { displayCommand: click } }),
        }),
      });
      ui.panel.listening(true);
      ui.panel.voiceDraft({ item, text, stable: 0, signal: speech.signal }, life.signal);
      await vi.advanceTimersByTimeAsync(130);
      expect(ui.next).toHaveBeenCalledTimes(1);
      item.stoppedAtMs = Date.now();
      ui.panel.prepareSpeech(item, life.signal);
      speech.abort();
      let release: (() => void) | undefined;
      if (mode === "failure") ui.next.mockRejectedValueOnce(new Error("capture failed"));
      if (mode === "late") ui.next.mockImplementationOnce(async () => {
        await new Promise<void>(resolve => { release = resolve; });
        return undefined;
      });
      item.transcript = text;
      ui.panel.prepareSpeech(item, life.signal);
      await vi.advanceTimersByTimeAsync(mode === "expired" ? 501 : 100);
      expect(ui.next).toHaveBeenCalledTimes(2);
      expect(ui.desktopTarget).not.toHaveBeenCalled();
      expect(ui.desktopInput).not.toHaveBeenCalled();
      expect(ui.requests).toHaveLength(0);
      if (mode === "superseded") await ui.next(life.signal, "later");
      if (mode === "withdrawn") item.withdrawn = true;
      if (mode === "changed pixels") ui.repaint("Replaced");
      // Change the native boundary without a watcher notice. The independent
      // pre-dispatch check must still detect the takeover.
      if (mode === "takeover") ui.userInput();
      item.singleInput = "click";
      item.outcome = "delegate";
      ui.panel.prepareSpeech(item, life.signal);
      voiceEvidence.set(life.signal, { items: [item], transcript: text });
      let capturesAtHit = -1;
      ui.desktopTarget.mockImplementationOnce(async () => {
        capturesAtHit = ui.next.mock.calls.length;
        return receiver;
      });
      const run = ui.panel.submit(text, true, undefined, undefined, life.signal);
      await vi.advanceTimersByTimeAsync(1200);
      expect(ui.inputs.length).toBe(["withdrawn", "changed pixels", "takeover"].includes(mode) ? 0 : 1);
      if (mode === "withdrawn") expect(ui.desktopTarget).not.toHaveBeenCalled();
      if (mode === "fresh") {
        expect(capturesAtHit).toBe(2);
        expect(ui.next.mock.invocationCallOrder[2]).toBeGreaterThan(ui.desktopTarget.mock.invocationCallOrder[0]);
        expect(ui.next.mock.invocationCallOrder[2]).toBeLessThan(ui.desktopInput.mock.invocationCallOrder[0]);
      }
      if (mode === "superseded") expect(capturesAtHit).toBe(4);
      if (["late", "expired", "failure"].includes(mode)) expect(capturesAtHit).toBe(3);
      release?.();
      await run;
      expect(ui.inputs.length).toBeLessThanOrEqual(1);
    });

  it.each(["before handoff", "during take", "full first", "full veto", "settled before handoff",
    "veto before handoff", "no candidate", "match failure", "correction", "wrong action", "no hint",
    "disagreement", "withdrawn", "takeover", "repaint"] as const)(
    "prepares only a local frame during voice delegation and arbitrates a late match (%s)", async mode => {
      vi.useFakeTimers();
      const life = new AbortController(), speech = new AbortController();
      const item: VoiceItem = { channel: "voice", utterance: 1, observedAtMs: 0, offersScope: true };
      const draft = "Click the blue circle", words = mode === "correction" ? "Click the blue square" : draft;
      let finishMatch!: () => void, finishFull!: () => void;
      const matching = new Promise<void>(r => { finishMatch = r; });
      const reading = new Promise<void>(r => { finishFull = r; });
      // Separate points make it observable which reader supplied the input.
      const read = vi.fn();
      const match = vi.fn(async (text: string) => {
        await matching;
        if (mode === "match failure") throw Error("unavailable");
        if (mode === "no candidate") return;
        const command: DisplayCommand = mode === "wrong action" ? { op: "move", x: 100, y: 50 } : click;
        return { words: text,
          result: { displayCommand: command, responseID: "draft" } };
      });
      const classify = vi.fn(async () => ({ kind: "direct" as const, recipient: "assistant" as const, singleInput: "click" as const }));
      const veto = mode === "full veto" || mode === "veto before handoff";
      const ui = fixture([{ op: "done", text: "Checked", basis: ["view"] }], {
        scopeReader: Object.assign(async () => undefined, { classify }),
        navigate: async () => ({ mode: "listen" }),
        planSpeechPicture: async () => undefined,
        locateScene: async () => Object.assign(async function* () {
          read();
          await reading;
          if (!veto) yield { displayCommand: { ...click, x: 240 }, responseID: "full" };
        }, { match }),
      });
      ui.panel.listening(true);
      ui.panel.voiceDraft({ item, text: draft, stable: 0, signal: speech.signal }, life.signal);
      await vi.advanceTimersByTimeAsync(130);
      expect(match).toHaveBeenCalledOnce();
      item.stoppedAtMs = Date.now();
      ui.panel.prepareSpeech(item, life.signal);
      speech.abort();
      item.transcript = words;
      ui.panel.prepareSpeech(item, life.signal);
      await vi.advanceTimersByTimeAsync(30);
      expect(read).toHaveBeenCalledOnce();
      expect(ui.next).toHaveBeenCalledTimes(1);
      const settled = mode === "settled before handoff" || mode === "veto before handoff";
      if (settled) {
        finishFull();
        await vi.advanceTimersByTimeAsync(5);
      }
      if (mode === "before handoff" || settled) {
        finishMatch();
        await vi.advanceTimersByTimeAsync(50);
        if (!settled) expect(ui.next).toHaveBeenCalledTimes(2);
      }
      expect(ui.desktopTarget).not.toHaveBeenCalled();
      expect(ui.desktopInput).not.toHaveBeenCalled();
      item.singleInput = mode === "no hint" ? undefined : mode === "disagreement" ? "move" : "click";
      item.outcome = "delegate";
      ui.panel.prepareSpeech(item, life.signal);
      voiceEvidence.set(life.signal, { items: [item], transcript: words });
      const run = ui.panel.submit(words, true, undefined, undefined, life.signal);
      await vi.advanceTimersByTimeAsync(75);
      if (mode === "withdrawn") item.withdrawn = true;
      if (mode === "takeover") ui.userInput();
      if (mode === "repaint") ui.repaint("User switched windows");
      const fullFirst = mode === "full first" || mode === "full veto";
      if (fullFirst) finishFull();
      else finishMatch();
      await vi.advanceTimersByTimeAsync(100);
      const draftWins = mode === "before handoff" || mode === "during take";
      const blocked = veto || mode === "withdrawn" || mode === "takeover" || mode === "repaint" || mode === "disagreement";
      const points = () => ui.inputs.map(i => [i.action, i.x]);
      if (draftWins) {
        expect(points()).toEqual([["click", 200]]);
        expect(classify).not.toHaveBeenCalled();
        if (mode === "before handoff")
          expect(ui.next.mock.invocationCallOrder[2]).toBeGreaterThan(ui.desktopTarget.mock.invocationCallOrder[0]);
      } else if (!blocked && (fullFirst || settled)) expect(points()).toEqual([["click", 480]]);
      else expect(points()).toEqual([]);
      // The losing answer must never resurrect a cancellation or issue a second click.
      finishFull();
      finishMatch();
      await vi.advanceTimersByTimeAsync(800);
      await run;
      expect(points()).toEqual(blocked ? [] : [["click", draftWins ? 200 : 480]]);
    });

  it.each(["click", "move", "drag", "legacy", "disagreement", "changed", "takeover", "withdrawn", "already withdrawn", "revised", "declined"] as const)(
    "shares one delegated scope only for the exact live picture (%s)", async mode => {
      vi.useFakeTimers();
      const item: VoiceItem = { channel: "voice", utterance: 1, observedAtMs: 0, offersScope: true };
      const speech = new AbortController(), life = new AbortController();
      const words = "Select the triangle";
      const op: "move" | "drag" | "click" = mode === "move" || mode === "drag" ? mode : "click";
      const command: DisplayCommand = op === "drag" ? { op, from: [50, 70], to: [240, 170] } : { op, x: 240, y: 170 };
      const classify = vi.fn(async () => ({ kind: "direct" as const, recipient: "assistant" as const, singleInput: op }));
      let resolve!: () => void;
      const locating = new Promise<void>(r => { resolve = r; });
      const veto = mode === "withdrawn" || mode === "already withdrawn";
      // An abandoned early proposal must not reappear via ordinary planning.
      const ui = fixture([...(veto ? [click] : []), { op: "done", text: "Checked", basis: ["view"] }], {
        scopeReader: Object.assign(async () => undefined, { classify }),
        navigate: async () => ({ mode: "listen" }),
        planSpeechPicture: async () => undefined,
        locateScene: async () => async function* () { await locating; if (mode !== "declined") yield { displayCommand: command }; },
      });
      ui.panel.listening(true);
      ui.panel.voiceDraft({ item, text: "Select", stable: 0, signal: speech.signal }, life.signal);
      await vi.advanceTimersByTimeAsync(120);
      item.stoppedAtMs = Date.now();
      speech.abort();
      item.transcript = words;
      ui.panel.prepareSpeech(item, life.signal);
      await vi.advanceTimersByTimeAsync(30);
      expect(classify).not.toHaveBeenCalled();
      expect(ui.desktopTarget).not.toHaveBeenCalled();
      if (mode === "declined") {
        resolve();
        await vi.advanceTimersByTimeAsync(5);
        expect(classify).toHaveBeenCalledOnce();
      }
      if (mode === "already withdrawn") item.withdrawn = true;
      item.singleInput = mode === "disagreement" ? "drag" : mode === "legacy" ? undefined : op;
      item.outcome = "delegate";
      ui.panel.prepareSpeech(item, life.signal);
      if (mode === "takeover") ui.userInput();
      if (mode === "changed") ui.repaint("New window");
      voiceEvidence.set(life.signal, { items: [item], transcript: words });
      const run = ui.panel.submit(words, true, undefined, undefined, life.signal);
      await vi.advanceTimersByTimeAsync(30);
      expect(ui.inputs).toEqual([]);
      if (mode === "withdrawn") item.withdrawn = true;
      if (mode === "revised") item.transcript = "Wait";
      resolve();
      await vi.advanceTimersByTimeAsync(500);
      await run;
      const reuse = ["move", "click", "drag"].includes(mode);
      expect(ui.inputs.map(input => input.action)).toEqual(reuse || mode === "legacy" ? [op] : []);
      if (veto) expect(ui.requests).toHaveLength(0);
      if (reuse) expect(classify).not.toHaveBeenCalled();
      if (mode === "legacy" || mode === "disagreement" || mode === "changed") expect(classify).toHaveBeenCalledOnce();
    });

  it.each(["same", "revision", "withdrawn"] as const)(
    "reads an unstable nomination before endpoint without granting input (%s)", async mode => {
      vi.useFakeTimers();
      const item: VoiceItem = { channel: "voice", utterance: 1, observedAtMs: 0, offersScope: true };
      const speech = new AbortController(), life = new AbortController();
      const words = "Select the triangle";
      const classify = vi.fn(async (_request: unknown, _signal: AbortSignal) => ({
        kind: "direct" as const, recipient: "other" as const, singleInput: "click" as const,
      }));
      const read = vi.fn();
      const ui = fixture([{ op: "done", text: "Checked", basis: ["view"] }], {
        scopeReader: Object.assign(async () => undefined, { classify }),
        navigate: async () => ({ mode: "look", action: "click", complete: true }),
        planSpeechPicture: async () => undefined,
        locateScene: async () => async function* () { read(); yield { displayCommand: click }; },
      });
      ui.panel.listening(true);
      const draft = (text: string) => ui.panel.voiceDraft({ item, text, stable: 0, signal: speech.signal }, life.signal);
      draft(words);
      await vi.advanceTimersByTimeAsync(160);
      expect(classify).toHaveBeenCalledOnce();
      expect(read).not.toHaveBeenCalled();
      expect(ui.desktopTarget).not.toHaveBeenCalled();
      if (mode !== "same") {
        if (mode === "revision") draft(words + " later");
        else { item.withdrawn = true; ui.panel.prepareSpeech(item, life.signal); }
        expect(classify.mock.calls[0][1].aborted).toBe(true);
      } else {
        item.stoppedAtMs = Date.now();
        speech.abort();
        item.transcript = words;
        ui.panel.prepareSpeech(item, life.signal);
        await vi.advanceTimersByTimeAsync(5);
        expect(read).toHaveBeenCalledOnce();
        item.singleInput = "click";
        item.outcome = "delegate";
        voiceEvidence.set(life.signal, { items: [item], transcript: words });
        const run = ui.panel.submit(words, true, undefined, undefined, life.signal);
        await vi.advanceTimersByTimeAsync(500);
        await run;
        expect(classify).toHaveBeenCalledOnce();
      }
      expect(ui.inputs).toEqual([]);
    });

  it.each(["click", "move", "drag", "late locator", "late look", "late different look", "late look withdrawn",
    "pending delegate receipt", "withdraw", "abort", "mute", "menu",
    "expired", "manual", "changed", "correction", "mismatch", "multiple actions", "visual condition", "late veto",
    "fragment", "custom rules", "cancel", "failed", "new utterance", "decline"] as const)(
    "locates once during speech and binds only the current approved instruction (%s)", async mode => {
      vi.useFakeTimers();
      const item: VoiceItem = { channel: "microphone", utterance: 1, observedAtMs: 0 };
      const speech = new AbortController(), life = new AbortController();
      const op: "click" | "move" | "drag" = mode === "drag" ? "drag" : mode === "move" ? "move" : "click";
      const command: DisplayCommand = op === "drag" ? { op, from: [50, 70], to: [240, 170] } : { op, x: 240, y: 170 };
      const first = op === "drag" ? "Carry A" : op === "move" ? "Hover" : "Select";
      const words = first + (mode === "correction" ? " the circle instead" : " the triangle");
      let frameLife: AbortSignal | undefined, release!: () => void, finish!: () => void;
      const locating = new Promise<void>(r => { release = r; });
      const resolving = new Promise<void>(r => { finish = r; });
      const delayed = ["late look", "late different look", "late look withdrawn"].includes(mode);
      let resume!: () => void;
      const navigation = new Promise<void>(r => { resume = r; });
      const read: string[] = [];
      const scopeReader = Object.assign(async () => undefined, { classify: async () => ({
        kind: "direct" as const, recipient: "assistant" as const, singleInput: mode === "multiple actions" ? undefined : mode === "mismatch" ? "drag" as const : op,
        visualCondition: mode === "visual condition" ? "if selected" : undefined,
      }) });
      const ui = fixture([{ op: "done", text: "Checked", basis: ["view"] }], {
        scopeReader, instructions: mode === "custom rules" ? "Always ask before touching the screen" : "",
        navigate: async () => {
          if (!delayed) return { mode: "listen" };
          await navigation;
          return { mode: "look", complete: false, action: mode === "late different look" ? "move" : "click" };
        },
        planSpeechPicture: async () => undefined,
        locateScene: async (_view, _trace, signal) => {
          frameLife = signal;
          await locating;
          return async function* (request) {
            read.push(request.instruction);
            await resolving;
            if (mode !== "decline") yield { displayCommand: command };
          };
        },
      });
      ui.panel.listening(true);
      expect(ui.next).not.toHaveBeenCalled();
      const speak = (text: string) => ui.panel.voiceDraft({ item, signal: speech.signal, text, stable: 0,
        previous: mode === "fragment" ? [{ ...item, utterance: 0, transcript: "He said" }] : undefined }, life.signal);
      speak(first);
      await vi.advanceTimersByTimeAsync(5);
      if (mode === "fragment" || mode === "custom rules") {
        expect(frameLife).toBeUndefined();
        return;
      }
      expect(frameLife?.aborted).toBe(false);
      if (mode !== "late locator") release();
      speak(first + " the");
      await vi.advanceTimersByTimeAsync(140);
      expect(ui.next).toHaveBeenCalledOnce();
      expect(read).toEqual([]);
      expect(ui.desktopTarget).not.toHaveBeenCalled();
      if (mode === "abort") life.abort();
      if (mode === "withdraw") { item.withdrawn = true; ui.panel.prepareSpeech(item, life.signal); }
      if (mode === "cancel") ui.panel.stop();
      if (mode === "mute") ui.panel.listening(false);
      if (mode === "menu") ui.panel.menu(true);
      if (mode === "failed") { item.failed = true; ui.panel.prepareSpeech(item, life.signal); }
      if (mode === "new utterance") ui.panel.prepareSpeech({ ...item, utterance: 2 }, life.signal);
      if (mode === "expired") await vi.advanceTimersByTimeAsync(6100);
      if (["abort","withdraw","cancel","mute","menu","failed","new utterance","expired"].includes(mode)) {
        expect(frameLife?.aborted).toBe(true);
        expect(ui.inputs).toEqual([]);
        return;
      }
      item.stoppedAtMs = Date.now();
      ui.panel.prepareSpeech(item, life.signal);
      speech.abort();
      item.transcript = words;
      ui.panel.prepareSpeech(item, life.signal);
      if (mode === "late locator") release();
      await vi.advanceTimersByTimeAsync(10);
      expect(read).toEqual([words]);
      if (delayed) {
        resume();
        await vi.advanceTimersByTimeAsync(10);
        expect(frameLife?.aborted).toBe(false);
        expect(ui.next).toHaveBeenCalledOnce();
      }
      expect(ui.desktopTarget).not.toHaveBeenCalled();
      if (mode === "manual") ui.userInput();
      if (mode === "changed") ui.repaint("Another window");
      if (mode === "correction") item.transcript = "No, stop";
      if (mode !== "pending delegate receipt") item.outcome = "delegate";
      ui.panel.prepareSpeech(item, life.signal);
      voiceEvidence.set(life.signal, { items: [item], transcript: item.transcript });
      const end = ui.panel.submit(item.transcript, true, undefined, undefined, life.signal);
      await vi.advanceTimersByTimeAsync(30);
      expect(ui.inputs).toEqual([]);
      if (mode === "late veto" || mode === "late look withdrawn") item.withdrawn = true;
      finish();
      await vi.advanceTimersByTimeAsync(500);
      await end;
      const allowed = ["click", "move", "drag", "pending delegate receipt", "late locator", "late look",
        "late different look"].includes(mode);
      expect(ui.inputs.map(x => x.action)).toEqual(allowed ? [op] : []);
      expect(ui.requests).toHaveLength(item.withdrawn ? 0 : 1);
      expect(frameLife?.aborted).toBe(true);
    });

  it.each([["assistant", false], ["other", false], ["none", false], ["other", true], ["assistant", true],
    ["none", true]] as const)(
    "honors the addressee of a complete spoken request on ordinary handoff (%s, abbreviated %s)", async (recipient, abbreviated) => {
      vi.useFakeTimers();
      const words = "Addressed instruction";
      const item: VoiceItem = { channel: "voice", utterance: 2, observedAtMs: 0, transcript: words, outcome: "delegate" };
      const life = new AbortController();
      let complete!: () => void;
      const waiting = new Promise<void>(r => { complete = r; });
      const scopeReader = Object.assign(async () => undefined, { classify: async () => {
        await waiting;
        return { recipient, kind: "direct" as const, singleInput: "click" as const };
      } });
      const ui = fixture([click, { op: "done", text: "Finished", basis: ["view"] }], { scopeReader });
      voiceEvidence.set(life.signal, { items: [item], transcript: words });
      const end = ui.panel.submit(abbreviated ? "instruction" : words, true, undefined, undefined, life.signal);
      await vi.advanceTimersByTimeAsync(200);
      expect(ui.inputs).toEqual([]);
      complete();
      await vi.advanceTimersByTimeAsync(500);
      await end;
      expect(ui.inputs.map(row => row.action)).toEqual(recipient === "assistant" ? ["click"] : []);
      if (recipient !== "assistant") expect(ui.desktopTarget).not.toHaveBeenCalled();
    });

  it.each(["drag", "click", "modified", "endpoint", "stability", "ready first", "stable later", "handoff", "changed", "withdrawn", "correction", "declined", "ambiguous",
    "late correction", "receiver changed", "confirmation", "wrong command", "new utterance", "uncertain", "mute", "control pending", "tentative question"] as const)(
    "admits a separately checked gesture only on the same live speech and carries its receipt (%s)", async mode => {
      vi.useFakeTimers();
      const item: VoiceItem = { channel: "mic", utterance: 1, observedAtMs: 0 };
      const action = mode === "click" || mode === "modified" ? "click" : "drag";
      const words = (mode === "modified" ? "Double right click the triangle with Option" : action === "click" ? "Click the triangle" : "Drag the circle to the triangle") +
        (mode === "tentative question" ? "?" : "");
      const draft = new AbortController(), life = new AbortController();
      let release!: () => void, selected!: () => void;
      const hold = new Promise<void>(r => { release = r; });
      const decision = new Promise<void>(r => { selected = r; });
      const request: DisplayCommand = mode === "modified"
        ? { ...click, count: 2, modifiers: ["option"], button: "right" } :
        action === "click" || mode === "wrong command" ? click :
        { op: "drag", from: [40, 20], to: [320, 120], ...(mode === "confirmation" && { confirm: "Check first" }) };
      const classify = vi.fn(async () => ({ kind: "direct" as const, recipient: "assistant" as const,
        singleInput: mode === "ambiguous" ? undefined : action as "click" | "drag" }));
      const ui = fixture([{ op: "assess", remaining: [], basis: [action], text: "I checked the result." }], {
        reviewDisplayResult: true,
        scopeReader: Object.assign(async () => undefined, { classify }),
        uncertain: mode === "uncertain", changeAfterHit: mode === "receiver changed",
        navigate: async value => {
          await decision;
          if (value.text !== words) return { mode: "listen" };
          value.look?.({ mode: "look", action, complete: true });
          return { mode: "gesture", action, source: action === "drag" ? "circle" : undefined,
            target: "triangle", reviewed: value.text };
        },
        planSpeechPicture: async () => async function* () {
          await hold;
          yield { displayCommand: request };
        },
      });
      ui.panel.listening(true);
      const update = (text: string, stable = text.length) =>
        ui.panel.voiceDraft({ item, text, stable, signal: draft.signal }, life.signal);
      const later = mode === "ready first" || mode === "stable later";
      update(words, later || mode === "stability" || mode === "endpoint" ? 0 :
        mode === "tentative question" ? words.length - 1 : words.length);
      await vi.advanceTimersByTimeAsync(100);
      if (mode === "endpoint") {
        item.stoppedAtMs = 100;
        ui.panel.prepareSpeech(item, life.signal);
        draft.abort();
        item.transcript = words;
        ui.panel.prepareSpeech(item, life.signal);
      }
      if (mode === "stability") update(words);
      selected();
      await vi.advanceTimersByTimeAsync(90);
      expect(ui.inputs).toHaveLength(0);
      if (mode === "changed") ui.repaint("Other receiver");
      if (mode === "withdrawn") ui.userInput();
      if (mode === "correction") update(words + " actually no");
      if (mode === "mute") ui.panel.listening(false);
      if (mode === "declined") { item.outcome = "ignore"; ui.panel.prepareSpeech(item, life.signal); }
      if (mode === "control pending") { item.withdrawn = true; ui.panel.prepareSpeech(item, life.signal); }
      if (mode === "new utterance") ui.panel.prepareSpeech({ ...item, utterance: 2 }, life.signal);
      if (mode === "late correction") ui.desktopTarget.mockImplementationOnce(async () => {
        update(words + " wait"); return receiver;
      });
      const send = () => {
        item.transcript = words;
        item.outcome = "delegate";
        ui.panel.prepareSpeech(item, life.signal);
        voiceEvidence.set(life.signal, { items: [item], transcript: words });
        return ui.panel.submit(words, true, undefined, undefined, life.signal);
      };
      const running = mode === "handoff" ? send() : undefined;
      await vi.advanceTimersByTimeAsync(50);
      release();
      await vi.advanceTimersByTimeAsync(400);
      if (later) {
        expect(ui.inputs).toHaveLength(0);
        if (mode === "ready first") {
          item.stoppedAtMs = Date.now();
          ui.panel.prepareSpeech(item, life.signal);
          draft.abort();
          item.transcript = words;
          ui.panel.prepareSpeech(item, life.signal);
        } else update(words);
        await vi.advanceTimersByTimeAsync(200);
      }
      const allowed = later || ["drag", "click", "modified", "endpoint", "stability", "handoff", "uncertain"].includes(mode);
      expect(ui.inputs.map(i => i.action)).toEqual(allowed ? [action] : []);
      if (!allowed) { life.abort(); return; }
      if (!running) expect(item.outcome).toBeUndefined();
      if (mode === "modified") expect(ui.inputs[0]).toMatchObject({ button: "right", count: 2, modifiers: ["option"] });
      expect(ui.requests).toHaveLength(running ? 1 : 0);
      const settled = running ?? send();
      await vi.advanceTimersByTimeAsync(500);
      await settled;
      expect(ui.inputs).toHaveLength(1);
      if (mode !== "uncertain") {
        expect(ui.requests[0].displayHistory).toMatchObject([{ command: { op: action }, receipt: 1, result: "sent" }]);
        expect(ui.requests[0].displayReceipts).toEqual({ [action]: 1 });
        expect(ui.requests[0].displayReview?.proposal.op).toBe("verify");
      }
    });

  it("carries a rejected spoken navigation into the panel without retrying it", async () => {
    vi.useFakeTimers();
    const readControlPermissions = vi.fn(async () => limited);
    const ui = fixture([click], { navigation: "open_app", readControlPermissions, manageControlPermissions: vi.fn() });
    ui.desktopTarget.mockResolvedValueOnce({ ok: false, reason: "accessibility_denied" });
    const { update, end } = say(ui);
    update("Open Fixture");
    await vi.advanceTimersByTimeAsync(200);
    expect(ui.desktopTarget).toHaveBeenCalledOnce();
    await end("Open Fixture");
    expect(readControlPermissions).toHaveBeenCalledOnce();
    expect(ui.panel.state).toMatchObject({ phase: "error", controlPermissionId: 1, listening: true });
    expect(ui.panel.state.caption).toContain("selected apps");
    ui.panel.voiceReply("I heard you");
    expect(ui.panel.state.controlPermissionId).toBe(1);
    expect(ui.inputs).toEqual([]);
    expect(ui.requests).toEqual([]);
  });

  it.each(["open_app", "move"] as const)("does %s while still speaking, and hands the receipt to one final request", async op => {
    vi.useFakeTimers();
    const ui = fixture([...(op === "move" ? [{ op, x: 20, y: 50 } as const] : []),
      { op: "done", basis: [op], text: "I can see the control" }], { navigation: op === "move" ? "point" : "open_app" });
    const { update, speech, end } = say(ui);
    update("Please");
    update("Please take the first step.");
    expect(ui.panel.state.heard).toBe("Please take the first step.");
    await vi.advanceTimersByTimeAsync(120);
    expect(speech.signal.aborted).toBe(false);
    expect(ui.inputs.map(i => i.action)).toEqual([op]);
    expect(ui.requests.map(r => r.instruction)).toEqual(op === "move" ? ["Please take the first step."] : []);
    if (op === "move") expect(ui.requests[0].conversation).toHaveLength(0);
    update("Please take the first step and check");
    await vi.advanceTimersByTimeAsync(220);
    await end("Please take the first step and check the control");
    expect(ui.requests.at(-1)!.displayHistory).toMatchObject([{ command: { op }, receipt: 1, result: "sent" }]);
    expect(ui.requests.at(-1)!.displayReceipts).toEqual({ [op]: 1 });
    expect(ui.requests.at(-1)!.displayObservations?.delivered).toMatchObject([{ op, receipt: 1, after: expect.any(Number) }]);
    expect(ui.requests.at(-1)!.conversation.filter(m => m.speaker === "user")).toHaveLength(1);
    expect(ui.inputs).toHaveLength(1);
    expect(ui.panel.state).toMatchObject({ phase: "done", listening: true });
    expect(ui.panel.state.heard).toBeUndefined();
    ui.expectDisplayOnly();
  });

  it("shows the actual overlapping controls under the hotspot without snapping or changing focus", async () => {
    vi.useFakeTimers();
    const controls: DesktopObservation["controlHints"] = [
      ["editor", 160, 50, 120, 30], ["button", 100, 50, 3, 3], ["button", 98, 50, 3, 3],
    ];
    const ui = fixture([{ op: "move", x: 100, y: 50 }, { op: "done", basis: ["move"], text: "Over the box" }],
      { cursorPosition: [200, 100], controlHints: controls });
    const { update, end } = say(ui);
    update("Point to the Fixture");
    await vi.advanceTimersByTimeAsync(200);
    await end("Point to the Fixture and tell me whether we got there.");
    const messages = ui.wireMessages.at(-1) as { content: { text: string }[] }[];
    const data = JSON.parse(messages[1].content[0].text);
    expect(data.pointerPixels).toEqual({ x: 100, y: 50, inside: controls.slice(0, 2) });
    expect(data.previous[0]).toMatchObject({ command: { op: "move", x: 100, y: 50 }, receipt: 1, speechTarget: "Fixture" });
    expect(data.keyboardFocus).toBeUndefined();
    expect(ui.inputs).toHaveLength(1);
  });

  it("hands off a spoken scroll with the native scroll position and the post-dispatch picture", async () => {
    vi.useFakeTimers();
    const ui = fixture([{ op: "scroll", x: 230, y: 104, dy: -280 },
      { op: "done", basis: ["scroll"], text: "The next visible item is the editor" }],
    { navigate: async () => ({ mode: "scroll", direction: "down", target: "list" }) });
    const scrollPosition = { axis: "y", before: 0, after: 0.6 };
    ui.desktopInput.mockResolvedValueOnce({ ok: true, dispatch: "sent", afterMs: 201, scrollPosition } as
      Awaited<ReturnType<typeof ui.desktopInput>>);
    const { update, speech, end } = say(ui);
    update("Scroll the list down one page.");
    await vi.advanceTimersByTimeAsync(200);
    expect(speech.signal.aborted).toBe(false);
    expect(ui.requests[0].speaking).toEqual({ target: "list", direction: "down" });
    expect(ui.desktopInput).toHaveBeenCalledOnce();
    const submit = end("Scroll the list down one page. What comes next?");
    await vi.advanceTimersByTimeAsync(500);
    await submit;
    expect(ui.requests.at(-1)?.displayHistory).toMatchObject([{ command: { op: "scroll" }, receipt: 1,
      result: "sent", scrollPosition }]);
    expect(ui.requests.at(-1)?.displayHistory?.[0]).not.toHaveProperty("effect");
    expect(ui.requests.at(-1)?.desktop?.layout.displays[0].captureTime).toBeGreaterThan(201);
    expect(ui.requests.at(-1)?.displayReceipts).toEqual({ scroll: 1 });
    expect(ui.desktopInput).toHaveBeenCalledOnce();
    expect(ui.panel.state.phase).toBe("done");
  });

  it.each([
    { op: "scroll", x: 230, y: 104, dy: 120 },
    { op: "scroll", x: 230, y: 104, dy: -120, modifiers: ["cmd"] },
    { op: "scroll", x: 230, y: 104, dy: -120, confirm: "Confirm?" },
    { op: "scroll", x: 230, y: 104, dy: -120, dx: -25 },
    { op: "click", x: 230, y: 104 },
  ] as const)("never changes a spoken scroll into a different input (%o)", async command => {
    vi.useFakeTimers();
    const ui = fixture([command], { navigate: async () => ({ mode: "scroll", direction: "down", target: "list" }) });
    const { update, speech } = say(ui);
    update("Scroll the list down one page.");
    await vi.advanceTimersByTimeAsync(200);
    expect(ui.desktopInput).not.toHaveBeenCalled();
    speech.abort();
  });

  it("uses a late first clause exactly once when VAD splits a continuing request", async () => {
    vi.useFakeTimers();
    const navigate = vi.fn(async () => ({ mode: "point" as const, target: "circle" }));
    const ui = fixture([{ op: "move", x: 20, y: 25 }, { op: "done", text: "The title", basis: ["view"] }],
      { navigate });
    const session = new AbortController(), speech = new AbortController();
    const first: VoiceItem = { channel: "live", utterance: 1, observedAtMs: 1, stoppedAtMs: 2 };
    const last: VoiceItem = { channel: "live", utterance: 2, observedAtMs: 3 };
    ui.panel.listening(true);
    const update = () => ui.panel.voiceDraft({ item: last, signal: speech.signal, text: "then read",
      stable: 0, previous: [first], preceding: first.transcript ? [{ utterance: 1, transcript: first.transcript }] : undefined },
    session.signal);
    update();
    await vi.advanceTimersByTimeAsync(150);
    expect(navigate).not.toHaveBeenCalled();
    first.transcript = "Point to the circle";
    update();
    await vi.advanceTimersByTimeAsync(200);
    expect(ui.inputs.map(e => e.action)).toEqual(["move"]);
    expect(navigate).toHaveBeenCalledWith(expect.objectContaining({ text: "Point to the circle\nthen read" }), expect.any(AbortSignal));
    speech.abort();
    voiceEvidence.set(session.signal, { items: [first, last], transcript: "then read the title",
      preceding: [{ utterance: 1, transcript: first.transcript }] });
    await ui.panel.submit("then read the title", true, undefined, undefined, session.signal);
    expect(ui.requests.at(-1)).toMatchObject({
      instruction: "Point to the circle\nthen read the title", displayReceipts: { move: 1 },
    });
    expect(ui.inputs).toHaveLength(1);
    expect(ui.requests.at(-1)?.conversation.filter(row => row.speaker === "user")).toHaveLength(1);
  });

  it("reports both drag endpoints on the original grid and leaves any correction to the model", async () => {
    const ui = fixture([
      { op: "drag", from: [100, 75], to: [300, 150] },
      { op: "drag", from: [100, 75], to: [360, 180], verify: true },
      { op: "assess", remaining: [], basis: ["drag"], text: "Placed" },
    ], { reviewDisplayResult: true });
    await ui.panel.submit("Place the item into its destination");
    const body = (n: number) => JSON.parse((ui.wireMessages[n] as { content: { text: string }[] }[])[1].content[0].text);
    // The observation grid spans 488 pixels including the previews, the input tile spans 400.
    expect(body(1).previous[0]).toMatchObject({ result: "sent", receipt: 1, dragPercent: { press: [20, 25], release: [61, 50] } });
    expect(body(2).delivered.dragPercent).toEqual({ press: [20, 25], release: [74, 60] });
    expect(ui.inputs.map(row => [row.toX, row.toY])).toEqual([[600, 300], [720, 360]]);
  });

  it("preserves early wheel receipts and their next picture without labelling identical pixels", async () => {
    vi.useFakeTimers();
    const ui = fixture([{ op: "scroll", x: 20, y: 25, dy: -180 },
      { op: "done", basis: ["scroll"], text: "draft" },
      { op: "assess", remaining: ["Check the requested pane"] },
      { op: "scroll", x: 150, y: 220, dy: -180, verify: true },
      { op: "assess", remaining: [], basis: ["scroll"], text: "Now at row 8" },
    ], { navigate: async () => ({ mode: "scroll", direction: "down", target: "list" }),
      reviewDisplayResult: true });
    ui.desktopInput.mockImplementationOnce(async input => {
      ui.inputs.push(input);
      return { ok: true, dispatch: "sent", afterMs: 201 };
    });
    const { update, end } = say(ui);
    update("Scroll the list down one page");
    await vi.advanceTimersByTimeAsync(500);
    const final = end("Scroll the list down one page and read the first row.");
    await vi.advanceTimersByTimeAsync(1000);
    await final;
    expect(ui.requests[1].displayHistory?.[0]).not.toHaveProperty("effect");
    expect(ui.requests[1].desktop?.image).toBe(ui.requests[0].desktop?.image);
    expect(ui.requests[1].desktop?.layout.displays[0].captureTime).toBeGreaterThan(201);
    const review = JSON.parse((ui.wireMessages[2] as { content: { text: string }[] }[])[1].content[0].text);
    expect(review.scrolls[0]).not.toHaveProperty("effect");
    expect(review.scrolls).toMatchObject([{ result: "sent", receipt: 1, command: { op: "scroll", x: 20, y: 25 } }]);
    expect(ui.inputs.map(e => e.x)).toEqual([40, 300]);
    expect(ui.panel.state.reply?.text).toBe("Now at row 8");
  });

  it("can finish two early actions from a single ASR snapshot with distinct spoken boundaries", async () => {
    vi.useFakeTimers();
    const first = "Move the pointer to the field";
    const sentence = first + ", scroll the list down one page.";
    const navigate = vi.fn<NonNullable<Options["navigate"]>>()
      .mockResolvedValueOnce({ mode: "point", target: "field", through: first })
      .mockResolvedValueOnce({ mode: "scroll", target: "list", direction: "down" });
    const ui = fixture([{ op: "move", x: 50, y: 15 }, { op: "scroll", x: 230, y: 104, dy: -120 },
      { op: "done", text: "Both done", basis: ["move", "scroll"] }], { navigate, cursorPosition: [100, 30] });
    const { update, speech, end } = say(ui);
    update(sentence);
    await vi.advanceTimersByTimeAsync(500);
    expect(speech.signal.aborted).toBe(false);
    expect(navigate).toHaveBeenCalledTimes(2);
    expect(navigate.mock.calls[1][0]).toMatchObject({ text: sentence, handled: first });
    const second = JSON.parse((ui.wireMessages[1] as { content: { text: string }[] }[])[1].content[0].text);
    expect(second.previous).toEqual([{ op: "move", result: "sent", speechTarget: "field" }]);
    expect(second.navigation).toEqual({ destination: "list", direction: "down" });
    expect(second.pointerPercent).toHaveLength(2);
    expect(second).not.toHaveProperty("pointerPixels");
    expect(ui.inputs.map(v => v.action)).toEqual(["move", "scroll"]);
    const final = end(sentence);
    await vi.advanceTimersByTimeAsync(500);
    await final;
    expect(ui.requests.at(-1)?.displayReceipts).toMatchObject({ move: 1, scroll: 1 });
    expect(ui.inputs).toHaveLength(2);
  });

  it("can prepare the task type before navigation settles without consuming a rejected proposal", async () => {
    vi.useFakeTimers();
    const classify = vi.fn(async () => ({ kind: "direct" as const, recipient: "assistant" as const }));
    const scopeReader = Object.assign(vi.fn(async () => undefined), { classify });
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const ui = fixture([], { scopeReader, navigate: async draft => { draft.prepare?.(); await held; return undefined; } });
    const life = new AbortController(), draft = new AbortController();
    const item: VoiceItem = { channel: "live", utterance: 1, observedAtMs: 4 };
    const say = (text: string) => ui.panel.voiceDraft({ text, stable: 6, item, signal: draft.signal }, life.signal);
    ui.panel.listening(true);
    say("Open Fixture");
    await vi.advanceTimersByTimeAsync(120);
    say("Open Fixture and read");
    say("Open Fixture and read the title");
    await vi.advanceTimersByTimeAsync(50);
    expect(classify).toHaveBeenCalledTimes(1);
    expect(classify).toHaveBeenCalledWith({ instruction: "Open Fixture and read the title" }, expect.any(AbortSignal));
    expect(scopeReader).not.toHaveBeenCalled();
    expect(ui.inputs).toHaveLength(0);
    draft.abort();
    release();
    await vi.advanceTimersByTimeAsync(300);
    expect(ui.inputs).toHaveLength(0);
    life.abort();
  });
  it.each([true, false])("a different audio interpretation requires a fresh full-speech classification (%s)", async match => {
    vi.useFakeTimers();
    const classify = vi.fn(async () => ({ kind: "direct" as const, recipient: "assistant" as const }));
    const scopeReader = Object.assign(vi.fn(async () => undefined), { classify });
    const ui = fixture([{ op: "done", basis: ["open_app"], text: "Checked" }], { scopeReader, navigation: "open_app" });
    const life = new AbortController(), draft = new AbortController();
    const item: VoiceItem = { channel: "live", utterance: 2, observedAtMs: 4 };
    const say = (text: string) => ui.panel.voiceDraft({ text, stable: 2, item, signal: draft.signal }, life.signal);
    ui.panel.listening(true);
    say("Open Fixture and");
    await vi.advanceTimersByTimeAsync(400);
    expect(ui.inputs.map(row => row.action)).toEqual(["open_app"]);
    say("Open Fixture and read");
    say("Open Fixture and read the year");
    await vi.advanceTimersByTimeAsync(100);
    expect(classify).toHaveBeenCalledOnce();
    expect(scopeReader).not.toHaveBeenCalled();
    item.stoppedAtMs = 600;
    ui.panel.prepareSpeech(item, life.signal);
    draft.abort();
    item.transcript = match ? "Open Fixture and read the year" : "Open Fixture and read the month";
    ui.panel.prepareSpeech(item, life.signal);
    voiceEvidence.set(life.signal, { items: [item], transcript: item.transcript });
    const finished = ui.panel.submit("Read", true, undefined, undefined, life.signal);
    await vi.advanceTimersByTimeAsync(500);
    await finished;
    expect(classify).toHaveBeenCalledTimes(2);
    expect(classify.mock.calls.at(-1)).toEqual([expect.objectContaining({ instruction: item.transcript, audioReading: "Read" }), expect.any(AbortSignal)]);
    expect(ui.requests[0].instruction).toBe(item.transcript);
    expect(ui.inputs.map(row => row.action)).toEqual(["open_app"]);
  });

  it.each(["current","different item","rewrite","new view","expired","failed"] as const)(
    "reads the navigation result during audio routing, with %s evidence", async state => {
      vi.useFakeTimers();
      const ui = fixture([{op:"done",basis:["view"],text:"Checked."}], {navigation:"open_app",
        readVisible: vi.fn(async () => [{ text:"After opening", box:[0,0,1,1] as [number,number,number,number] }])});
      const life = new AbortController(), draft = new AbortController();
      const item: VoiceItem = {channel:"v",utterance:1,observedAtMs:Date.now()};
      const text = "Open Fixture and read the heading";
      ui.panel.listening(true);
      ui.panel.voiceDraft({text,stable:20,item,signal:draft.signal},life.signal);
      await vi.advanceTimersByTimeAsync(150);
      expect(ui.inputs.map(row => row.action)).toEqual(["open_app"]);
      item.stoppedAtMs = Date.now();
      const before = ui.next.mock.calls.length;
      ui.panel.prepareSpeech(item,life.signal);
      draft.abort();
      item.transcript = text;
      ui.panel.prepareSpeech(item,life.signal);
      await vi.advanceTimersByTimeAsync(10);
      expect(ui.next).toHaveBeenCalledTimes(before + 1);
      expect(ui.requests).toHaveLength(0);
      expect(ui.inputs).toHaveLength(1);
      const early = await ui.next.mock.results[before].value;
      if (state === "new view") await ui.next(life.signal, "replacement");
      if (state === "expired") await vi.advanceTimersByTimeAsync(520);
      if (state === "failed") item.failed = true;
      const transcript = state === "rewrite" ? "Look at the footer" : text;
      voiceEvidence.set(life.signal,{items:[state === "different item" ? {...item} : item], transcript});
      const end = ui.panel.submit(transcript,true,undefined,undefined,life.signal);
      await vi.advanceTimersByTimeAsync(500);
      await end;
      expect(ui.requests).toHaveLength(1);
      expect(ui.requests[0].desktop === early).toBe(state === "current");
      expect(ui.inputs).toHaveLength(1);
    });
  it.each(["match", "revised", "withdrawn", "other utterance", "manual input", "moved", "different audio",
    "invalid proposal", "second proposal", "fragment", "mention", "mute", "failed"] as const)(
    "grounds speech before delegation and holds device access until a fresh match (%s)", async mode => {
      vi.useFakeTimers();
      const words = "Please click the blue tab";
      const life = new AbortController(), draft = new AbortController();
      const item: VoiceItem = { channel: "mic", utterance: 3, observedAtMs: 10 };
      const classify = vi.fn(async () => ({ kind: "direct" as const, recipient: "assistant" as const, singleInput: "click" as const }));
      const scopeReader = Object.assign(async () => undefined, { classify });
      let previewSignal: AbortSignal | undefined;
      const early: Request[] = [];
      const done = { op: "done" as const, text: "Checked", basis: ["view" as const] };
      const ui = fixture([done], { scopeReader, navigate: async () => mode === "mention" ? { mode: "listen" } :
          { mode: "look", action: "click", complete: true },
        planSpeechPicture: async (_view, _trace, signal) => {
          previewSignal = signal;
          return async function* (request) {
            early.push(request);
            yield { displayCommand: mode === "invalid proposal" ? { op: "type", text: "untrusted" } : click };
            if (mode === "second proposal") yield { displayCommand: click };
          };
        },
      });
      ui.panel.listening(true);
      const previous = mode === "fragment" ? [{ ...item, utterance: 2, transcript: "Don't do this:" }] : undefined;
      ui.panel.voiceDraft({ text: words, stable: words.length, signal: draft.signal, item, previous }, life.signal);
      await vi.advanceTimersByTimeAsync(300);
      expect(early).toHaveLength(previous || mode === "mention" ? 0 : 1);
      expect(ui.requests).toHaveLength(0);
      expect(ui.desktopTarget).not.toHaveBeenCalled();
      expect(ui.inputs).toHaveLength(0);
      if (mode === "withdrawn") {
        ui.panel.voiceDraft({ text: words + " actually wait", stable: 4, signal: draft.signal, item }, life.signal);
        expect(previewSignal?.aborted).toBe(true);
      }
      if (mode === "manual input") ui.userInput();
      if (mode === "moved") ui.repaint("Different window");
      if (mode === "mute") ui.panel.listening(false);
      item.stoppedAtMs = 400;
      ui.panel.prepareSpeech(item, life.signal);
      draft.abort();
      item.transcript = mode === "revised" ? "Do not click that" : words;
      if (mode === "failed") item.failed = true;
      ui.panel.prepareSpeech(item, life.signal);
      if (mode === "failed" || mode === "mute") {
        expect(previewSignal?.aborted).toBe(true);
        expect(ui.inputs).toHaveLength(0);
        return;
      }
      item.outcome = "delegate";
      ui.panel.prepareSpeech(item, life.signal);
      voiceEvidence.set(life.signal, { items: [mode === "other utterance" ? { ...item } : item], transcript: item.transcript });
      const running = ui.panel.submit(mode === "different audio" ? "Select a tab." : item.transcript,
        true, undefined, undefined, life.signal);
      await vi.advanceTimersByTimeAsync(500);
      await running;
      expect(ui.inputs.map(row => row.action)).toEqual(mode === "match" ? ["click"] : []);
      expect(ui.requests).toHaveLength(1);
      expect(ui.requests[0]?.displayHistory).toHaveLength(mode === "match" ? 1 : 0);
      if (mode === "match") {
        expect(early[0].instruction).toBe(words);
        expect(ui.desktopTarget.mock.calls[0][0].revision).toBeGreaterThan(early[0].desktop!.layout.revision);
        expect(classify).toHaveBeenCalledOnce();
      }
    });

  it.each(["pending", "ready click", "ready text", "no editor"] as const)(
    "never queues a fresh focused search behind an unfinished pointer preview (%s)", async mode => {
      vi.useFakeTimers();
      const words = "Find the design conversation in this window";
      const life = new AbortController(), draft = new AbortController();
      const item: VoiceItem = { channel: "mic", utterance: 2, observedAtMs: 10 };
      const scopeReader = Object.assign(async () => undefined, { classify: async () => ({ kind: "direct" as const, recipient: "assistant" as const }) });
      const started = vi.fn();
      let release!: () => void;
      const waiting = new Promise<void>(resolve => { release = resolve; });
      const direct = mode === "pending" || mode === "ready text";
      const answer = { op: "done" as const, text: "Checked", basis: ["view" as const] };
      let preview: AbortSignal | undefined;
      const ui = fixture(direct ? [{ op: "type", text: "design" }, answer] : [answer], {
        scopeReader, keyboardFocus: () => mode === "no editor" ? undefined : { kind: "editor", rect: [20, 10, 200, 80] },
        navigate: async () => ({ mode: "look", action: "find", complete: true }),
        planSpeechPicture: async (_desktop, _id, signal) => {
          preview = signal;
          return async function* () {
            started();
            if (mode === "pending" || mode === "no editor") await waiting;
            yield { displayCommand: direct ? { op: "type" as const, text: "outdated" } : click };
          };
        },
      });
      ui.panel.listening(true);
      ui.panel.voiceDraft({ text: words, stable: words.length, signal: draft.signal, item }, life.signal);
      await vi.advanceTimersByTimeAsync(300);
      expect(started).toHaveBeenCalledOnce();
      expect(ui.desktopTarget).not.toHaveBeenCalled();
      item.stoppedAtMs = 400;
      ui.panel.prepareSpeech(item, life.signal);
      draft.abort();
      item.transcript = words;
      ui.panel.prepareSpeech(item, life.signal);
      item.outcome = "delegate";
      ui.panel.prepareSpeech(item, life.signal);
      voiceEvidence.set(life.signal, { items: [item], transcript: words });
      const task = ui.panel.submit(words, true, undefined, undefined, life.signal);
      await vi.advanceTimersByTimeAsync(500);
      expect(preview?.aborted).toBe(mode !== "no editor");
      expect(ui.inputs.length).toBe(mode === "no editor" ? 0 : 1);
      release();
      await vi.advanceTimersByTimeAsync(500);
      await task;
      expect(ui.inputs.map(input => input.text ?? input.action)).toEqual([direct ? "design" : "click"]);
      expect(ui.requests).toHaveLength(direct ? 2 : 1);
      expect(ui.requests[0]?.displayHistory).toHaveLength(direct ? 0 : 1);
    });

  it.each(["asr first", "delegate first", "abort", "negation", "changed frame"] as const)(
    "keeps a partial visual request read-only until the complete words arrive (%s)", async mode => {
      vi.useFakeTimers();
      const item: VoiceItem = { channel: "v", utterance: 3, observedAtMs: 12 };
      const life = new AbortController(), draft = new AbortController();
      const words = "Click the blue tab";
      const scopeReader = Object.assign(async () => undefined, { classify: async () => ({ kind: "direct" as const, recipient: "assistant" as const }) });
      const read: string[] = [];
      let upload: AbortSignal | undefined;
      const ui = fixture([{ op: "done", basis: ["view"], text: "Checked" }], { scopeReader,
        navigate: async value => {
          value.look?.({ mode: "look", action: "click", complete: false });
          return { mode: "listen" };
        },
        planSpeechPicture: async (_desktop, _id, signal) => {
          upload = signal;
          return async function* (request) {
            read.push(request.instruction);
            yield { displayCommand: click };
          };
        },
      });
      ui.panel.listening(true);
      ui.panel.voiceDraft({ item, signal: draft.signal, text: "Click the blue.", stable: 0 }, life.signal);
      await vi.advanceTimersByTimeAsync(200);
      expect(upload?.aborted).toBe(false);
      expect(read).toEqual([]);
      expect(ui.desktopTarget).not.toHaveBeenCalled();
      if (mode === "abort") {
        life.abort();
        expect(upload?.aborted).toBe(true);
        return;
      }
      item.stoppedAtMs = 210;
      ui.panel.prepareSpeech(item, life.signal);
      draft.abort();
      if (mode === "changed frame") ui.repaint("Other user's window");
      if (mode !== "delegate first") {
        item.transcript = mode === "negation" ? "Don't click the blue tab" : words;
        ui.panel.prepareSpeech(item, life.signal);
        await vi.advanceTimersByTimeAsync(10);
        expect(read).toEqual(mode === "negation" ? [] : [words]);
      }
      expect(ui.desktopTarget).not.toHaveBeenCalled();
      voiceEvidence.set(life.signal, { items: [item], transcript: item.transcript });
      const running = ui.panel.submit(item.transcript ?? words, true, undefined, undefined, life.signal);
      item.outcome = "delegate";
      ui.panel.prepareSpeech(item, life.signal);
      await vi.advanceTimersByTimeAsync(500);
      await running;
      expect(ui.inputs.map(i => i.action)).toEqual(mode === "asr first" || mode === "delegate first" ? ["click"] : []);
      expect(read).toEqual(mode === "negation" ? [] : [words]);
      expect(upload?.aborted).toBe(true);
    });

  it.each(["move", "click", "drag"] as const)(
    "preserves the microphone interpretation (%s) as evidence, without executing it", async singleInput => {
      const ui = fixture([{ op: "done", basis: ["view"], text: "Checked" }]);
      const life = new AbortController();
      const item = { channel: "v", utterance: 9, observedAtMs: 4, stoppedAtMs: 25, singleInput, transcript: "Here." };
      ui.panel.listening(true);
      voiceEvidence.set(life.signal, { items: [item], transcript: item.transcript });
      await ui.panel.submit(item.transcript, true, undefined, undefined, life.signal);
      const messages = ui.wireMessages[0] as { content: { text: string }[] }[];
      expect(JSON.parse(messages[1].content[0].text)).toMatchObject({
        request: item.transcript, voiceInterpretation: { singleInput },
      });
      expect(ui.inputs).toHaveLength(0);
    });

  it("retains the actual subject across a paraphrased single utterance and read-only review", async () => {
    const classify = vi.fn(async () => ({ kind: "direct" as const, recipient: "assistant" as const }));
    const scopeReader = Object.assign(vi.fn(async () => undefined), { classify });
    const ui = fixture([click, { op: "done", basis: ["click"], text: "Selected" },
      { op: "done", basis: ["click"], text: "Checked" }], { reviewDisplayResult: true, scopeReader });
    const life = new AbortController();
    const item = { channel: "v", utterance: 8, observedAtMs: 4, stoppedAtMs: 25, transcript: "Select your introduction.", singleInput: "click" as const };
    ui.panel.listening(true);
    ui.panel.prepareSpeech(item, life.signal);
    await Promise.resolve();
    expect(classify).toHaveBeenCalledOnce();
    expect(scopeReader).not.toHaveBeenCalled();
    expect(ui.next).not.toHaveBeenCalled();
    expect(ui.inputs).toHaveLength(0);
    voiceEvidence.set(life.signal, { items: [item], transcript: item.transcript });
    await ui.panel.submit("Select an introduction.", true, undefined, undefined, life.signal);
    expect(classify).toHaveBeenCalledTimes(2);
    expect(ui.requests).toHaveLength(3);
    for (const request of ui.requests) expect(request.voiceInterpretation).toBeUndefined();
    for (const request of ui.requests) expect(request).toMatchObject({
      instruction: item.transcript, audioReading: "Select an introduction.",
    });
    expect(ui.requests.at(-1)?.displayReview).toBeDefined();
  });

  it.each(["different words", "another item", "discarded", "new speaker turn"])(
    "does not adopt a scope from %s", async reason => {
      const classify = vi.fn(async () => ({ kind: "direct" as const, recipient: "assistant" as const }));
      const scopeReader = Object.assign(vi.fn(async () => undefined), { classify });
      const ui = fixture([{ op: "done", basis: ["view"], text: "Checked" }], { scopeReader });
      ui.panel.listening(true);
      const life = new AbortController();
      const item: VoiceItem = { channel: "v", utterance: 2, observedAtMs: 3, stoppedAtMs: 9, transcript: "Read." };
      ui.panel.prepareSpeech(item, life.signal);
      await Promise.resolve();
      expect(classify).toHaveBeenCalledOnce();
      if (reason === "discarded") {
        item.outcome = "ignore";
        ui.panel.prepareSpeech(item, life.signal);
      }
      if (reason === "new speaker turn") ui.panel.prepareSpeech({ channel: "v", utterance: 3, observedAtMs: 12 }, life.signal);
      const transcript = reason === "different words" ? "Read the title." : item.transcript;
      voiceEvidence.set(life.signal, { items: [reason === "another item" ? { ...item } : item], transcript });
      await ui.panel.submit("Read.", true, undefined, undefined, life.signal);
      expect(classify).toHaveBeenCalledTimes(2);
      expect(ui.requests[0]?.instruction).toBe(transcript);
      expect(ui.inputs).toHaveLength(0);
    });

  it("sends one authoritative request through planning and review when dictation is split into three pieces", async () => {
    const ui = fixture([{ op: "type", text: "Close the door", verify: true },
      { op: "done", basis: ["type"], text: "Typed" }], { reviewDisplayResult: true });
    const session = new AbortController();
    const words = ["Enter the exact words.", "Close the door.", "Just enter them."];
    const items: VoiceItem[] = words.map((transcript, index) => ({
      utterance: index + 1, transcript, channel: "live", observedAtMs: index,
    }));
    ui.panel.listening(true);
    voiceEvidence.set(session.signal, { items, transcript: words[2],
      preceding: words.slice(0, 2).map((transcript, i) => ({ utterance: i + 1, transcript })) });
    await ui.panel.submit("Paraphrase of just the end", true, undefined, undefined, session.signal);
    expect(ui.wireMessages).toHaveLength(2);
    for (const raw of ui.wireMessages) {
      const messages = raw as { content: { text: string }[] }[];
      const body = JSON.parse(messages[1].content[0].text);
      expect(body.request).toBe(words.join("\n"));
      expect(body).not.toHaveProperty("precedingSpeech");
      expect(body).not.toHaveProperty("voiceTranscript");
      expect(body.audioReading).toBe("Paraphrase of just the end");
    }
    expect(ui.requests[1].displayReview?.proposal.op).toBe("verify");
    expect(ui.inputs.map(input => input.action)).toEqual(["type"]);
  });

  it("reconciles split speech once, keeps the original request and reviews independently", async () => {
    const spans = [{ part: 1, role: "superseded" as const, text: "North" },
      { part: 2, role: "content" as const, text: "South" }];
    const reconcile = vi.fn(async () => spans);
    const ui = fixture([click, { op: "type", text: "South", verify: true },
      { op: "done", text: "Entered South", basis: ["view", "type"] }], {
      reviewDisplayResult: true, interpretDesktop: { reconcile },
    });
    const ctl = new AbortController();
    ui.panel.listening(true);
    voiceEvidence.set(ctl.signal, { items: [], preceding: [{ utterance: 1, transcript: "Type North into the field." }],
      transcript: "Change that to South." });
    await ui.panel.submit("Change that to South.", true, undefined, undefined, ctl.signal);
    const source = "Type North into the field.\nChange that to South.";
    expect(reconcile).toHaveBeenCalledOnce();
    expect(ui.requests.map(r => r.instruction)).toEqual([source, source, source]);
    expect(ui.requests.map(r => r.speechSpans)).toEqual([spans, spans, undefined]);
    expect(JSON.stringify(ui.wireMessages[0])).toContain("speechSpans");
    expect(JSON.stringify(ui.wireMessages[2])).not.toContain("speechSpans");
    expect(ui.inputs).toMatchObject([{ action: "click" }, { action: "type", text: "South" }]);
  });

  it("retires a not-yet-sent proposal when a preceding fragment finishes during planning", async () => {
    let prior: { utterance: number; transcript: string }[] | undefined;
    const reconcile = vi.fn(async () => [{ part: 2, role: "content" as const, text: "ABC" }]);
    const ui = fixture([() => {
      prior = [{ utterance: 1, transcript: "Enter the exact letters." }];
      return { op: "type", text: "superseded" };
    }, { op: "type", text: "ABC" }, { op: "done", text: "Typed", basis: ["type"] }], {
      interpretDesktop: { reconcile },
    });
    const ctl = new AbortController();
    ui.panel.listening(true);
    voiceEvidence.set(ctl.signal, { items: [], get preceding() { return prior; }, transcript: "ABC" });
    await ui.panel.submit("ABC", true, undefined, undefined, ctl.signal);
    expect(reconcile).toHaveBeenCalledOnce();
    expect(ui.requests.at(-1)?.instruction).toBe("Enter the exact letters.\nABC");
    expect(ui.inputs).toMatchObject([{ action: "type", text: "ABC" }]);
  });

  it("rechecks new content after deferral, respecting dictation and a subsequent ASR correction", async () => {
    vi.useFakeTimers();
    const navigate = vi.fn<NonNullable<Options["navigate"]>>()
      .mockResolvedValueOnce({ mode: "listen" }).mockResolvedValueOnce({ mode: "listen" })
      .mockResolvedValue({ mode: "point", target: "square" });
    const ui = fixture([{ op: "move", x: 50, y: 15 }], { navigate });
    const { update, speech } = say(ui);
    update("Record this text");
    await vi.advanceTimersByTimeAsync(250);
    update("Record this text");
    await vi.advanceTimersByTimeAsync(250);
    expect(navigate).toHaveBeenCalledOnce();
    update("Record this text: point to the square");
    await vi.advanceTimersByTimeAsync(250);
    expect(navigate.mock.calls[1][0].text).toBe("Record this text: point to the square");
    expect(ui.inputs).toHaveLength(0);
    update("Point to the square");
    await vi.advanceTimersByTimeAsync(250);
    expect(ui.inputs.map(e => e.action)).toEqual(["move"]);
    speech.abort();
  });

  it.each([false, true])("keeps the latest continuation across a deferred second step (already queued %s)", async queued => {
    vi.useFakeTimers();
    let finish!: () => void;
    const navigate = vi.fn<NonNullable<Options["navigate"]>>()
      .mockResolvedValueOnce({ mode: "point", target: "square" })
      .mockImplementationOnce(async () => {
        await new Promise<void>(resolve => { finish = resolve; });
        return { mode: "listen" };
      })
      .mockResolvedValue({ mode: "scroll", direction: "down", target: "list" });
    const ui = fixture([{ op: "move", x: 20, y: 30 }, { op: "scroll", x: 230, y: 104, dy: -280 },
      { op: "done", text: "Scrolled", basis: ["scroll"] }], { navigate });
    const { update, end } = say(ui);
    const first = "Point to the square";
    const next = first + ", in the list";
    const full = next + " scroll down one page";
    update(first);
    await vi.advanceTimersByTimeAsync(200);
    update(next);
    await vi.advanceTimersByTimeAsync(200);
    if (!queued) {
      finish();
      await vi.advanceTimersByTimeAsync(200);
    }
    update(next + " scroll");
    update(full);
    if (queued) finish();
    await vi.advanceTimersByTimeAsync(200);
    expect(navigate).toHaveBeenCalledTimes(3);
    expect(navigate.mock.calls[2][0]).toMatchObject({ text: full, handled: first });
    expect(ui.inputs.map(e => e.action)).toEqual(["move", "scroll"]);
    await end(full);
    expect(ui.requests.at(-1)?.displayReceipts).toEqual({ move: 1, scroll: 1 });
    expect(ui.inputs).toHaveLength(2);
  });

  it("gives both live reviewers the correction that arrived while the first model was deciding", async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    const navigate = vi.fn<NonNullable<Options["navigate"]>>()
      .mockImplementationOnce(async () => {
        await new Promise<void>(resolve => { finish = resolve; });
        return { mode: "point", target: "square" };
      }).mockResolvedValue({ mode: "listen" });
    const ui = fixture([{ op: "observe" }], { navigate });
    const { update, speech } = say(ui);
    update("Point to the square.");
    await vi.advanceTimersByTimeAsync(150);
    const revised = "Point to the square, actually leave it alone.";
    update(revised);
    expect(navigate.mock.calls[0][0].latest?.()?.text).toBe(revised);
    finish();
    await vi.advanceTimersByTimeAsync(150);
    expect(ui.requests[0].instruction).toBe(revised);
    expect(ui.desktopInput).not.toHaveBeenCalled();
    speech.abort();
  });

  it.each(["no, the circle", "wait a moment", "and do not move it"])(
    "revokes an in-flight preflight on an appended revision: %s", async correction => {
      vi.useFakeTimers();
      const first = "Point to the square";
      const navigate = vi.fn<NonNullable<Options["navigate"]>>()
        .mockResolvedValueOnce({ mode: "point", target: "square", reviewed: first, confirm: async () => false })
        .mockResolvedValue({ mode: "listen" });
      const ui = fixture([{ op: "move", x: 32, y: 50 }], { navigate });
      const { update, speech } = say(ui);
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      ui.desktopTarget.mockImplementationOnce(async () => { await pending; return receiver; });
      update(first);
      await vi.advanceTimersByTimeAsync(120);
      expect(ui.desktopTarget).toHaveBeenCalledOnce();
      update(first + ", " + correction);
      release();
      await vi.advanceTimersByTimeAsync(250);
      expect(ui.inputs).toHaveLength(0);
      speech.abort();
    });

  it.each([true, false])("validates the latest growing prefix independently before dispatch, consent=%s", async consent => {
    vi.useFakeTimers();
    const first = "Switch to Calendar";
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const confirm = vi.fn(async () => consent);
    const navigate = vi.fn<NonNullable<Options["navigate"]>>()
      .mockImplementationOnce(async () => {
        await pending;
        return { mode: "open_app", target: "Calendar", reviewed: first, confirm };
      }).mockResolvedValue({ mode: "listen" });
    const ui = fixture([], { navigate });
    const { update, speech } = say(ui);
    update(first);
    await vi.advanceTimersByTimeAsync(120);
    update(first + ", now");
    const next = first + (consent ? ", then tell me what is coming up" : ", no, not yet");
    update(next);
    release();
    await vi.advanceTimersByTimeAsync(250);
    expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: next }), expect.any(AbortSignal));
    expect(ui.inputs.map(i => i.action)).toEqual(consent ? ["open_app"] : []);
    speech.abort();
  });

  it.each(["restore", "different", "withdraw", "revoke"] as const)(
    "withdraws a provisional grant throughout a slow ASR reconstruction: %s", async change => {
      vi.useFakeTimers();
      const first = "Switch to Calendar";
      const confirm = vi.fn(async () => change !== "revoke");
      const navigate = vi.fn<NonNullable<Options["navigate"]>>()
        .mockResolvedValueOnce({ mode: "open_app", target: "Calendar", reviewed: first, confirm })
        .mockResolvedValue({ mode: "listen" });
      const ui = fixture([], { navigate });
      const { update, speech } = say(ui);
      let release!: () => void;
      const wait = new Promise<void>(resolve => { release = resolve; });
      ui.desktopTarget.mockImplementationOnce(async () => { await wait; return receiver; });
      update(first);
      await vi.advanceTimersByTimeAsync(120);
      expect(ui.desktopTarget).toHaveBeenCalledOnce();
      update("Switch to C");
      release();
      await vi.advanceTimersByTimeAsync(360);
      expect(confirm).not.toHaveBeenCalled();
      expect(ui.inputs).toEqual([]);
      if (change === "withdraw") speech.abort();
      else update(change === "different" ? "Switch to Clock" : change === "revoke" ? first + ", no, wait" : first);
      await vi.advanceTimersByTimeAsync(200);
      expect(confirm).toHaveBeenCalledTimes(change === "restore" || change === "revoke" ? 1 : 0);
      expect(ui.inputs.map(i => i.action)).toEqual(change === "restore" ? ["open_app"] : []);
      if (change === "restore") expect(ui.desktopTarget).toHaveBeenCalledTimes(2);
      speech.abort();
    });

  it("rechecks the same receiver after a late harmless continuation without spending two grants", async () => {
    vi.useFakeTimers();
    const first = "Point to the square";
    const navigate = vi.fn<NonNullable<Options["navigate"]>>()
      .mockResolvedValueOnce({ mode: "point", target: "square", reviewed: first, confirm: async () => true })
      .mockResolvedValue({ mode: "listen" });
    const ui = fixture([{ op: "move", x: 32, y: 50 }], { navigate });
    const { update, speech } = say(ui);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    ui.desktopTarget.mockImplementationOnce(async () => { await pending; return receiver; });
    update(first);
    await vi.advanceTimersByTimeAsync(120);
    update(first + ", then describe the map");
    release();
    await vi.advanceTimersByTimeAsync(20);
    expect(ui.inputs).toEqual([]);
    await vi.advanceTimersByTimeAsync(180);
    expect(ui.desktopTarget).toHaveBeenCalledTimes(2);
    expect(ui.desktopInput).toHaveBeenCalledOnce();
    expect(ui.inputs.map(i => i.action)).toEqual(["move"]);
    speech.abort();
  });

  it("advances through distinct spoken targets without replaying a previous span", async () => {
    vi.useFakeTimers();
    const ui = fixture([
      { op: "move", x: 20, y: 30 }, { op: "move", x: 60, y: 50 },
      { op: "done", basis: ["move"], text: "Both controls were visited" },
    ], { navigate: async d => ({ mode: "point", target: d.text.includes("circle") ? "circle" : "square" }) });
    const { update, end } = say(ui);
    update("Visit the square.");
    await vi.advanceTimersByTimeAsync(200);
    update("Visit the square and then");
    await vi.advanceTimersByTimeAsync(200);
    expect(ui.inputs.map(i => i.action)).toEqual(["move"]);
    update("Visit the square and then the circle");
    await vi.advanceTimersByTimeAsync(200);
    expect(ui.inputs.map(i => i.action)).toEqual(["move", "move"]);
    // A revision through a consumed prefix must go to final reconciliation.
    update("Wait, it was the circle and then the square");
    await vi.advanceTimersByTimeAsync(200);
    expect(ui.inputs).toHaveLength(2);
    await end("Visit the square and then the circle");
    expect(ui.requests.at(-1)?.displayReceipts).toEqual({ move: 2 });
    expect(ui.requests.at(-1)?.displayHistory?.map(r => r.receipt)).toEqual([1, 2]);
    expect(ui.inputs).toHaveLength(2);
  });

  it.each(["revision", "stop", "mute", "finish", "manual"] as const)("discards a stale first step on %s at the receiver boundary", async reason => {
    vi.useFakeTimers();
    const ui = fixture([{ op: "move", x: 20, y: 10 }, { op: "observe" }]);
    const { update, speech, session } = say(ui);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    ui.desktopTarget.mockImplementationOnce(async () => { await pending; return receiver; });
    update("Point to the square");
    await vi.advanceTimersByTimeAsync(120);
    expect(ui.desktopTarget).toHaveBeenCalledOnce();
    if (reason === "revision") update("Point to the circle");
    if (reason === "stop") ui.panel.stop();
    if (reason === "mute") session.abort();
    if (reason === "finish") speech.abort();
    if (reason === "manual") ui.userInput();
    release();
    await vi.advanceTimersByTimeAsync(240);
    expect(ui.inputs).toEqual([]);
    if (reason === "revision") expect(ui.requests.at(-1)?.instruction).toBe("Point to the circle");
  });

  it.each([click, { op: "type", text: "draft" }, { op: "key", key: "Enter" },
    { op: "move", x: 20, y: 10, confirm: "Approve?" }] satisfies DisplayCommand[])(
    "waits for a final decision before admitting $op", async command => {
      vi.useFakeTimers();
      const ui = fixture([command]);
      const { update } = say(ui);
      update("Please continue");
      await vi.advanceTimersByTimeAsync(200);
      expect(ui.requests).toHaveLength(1);
      expect(ui.desktopTarget).not.toHaveBeenCalled();
      expect(ui.inputs).toHaveLength(0);
    });

  it("does not replay an early action when the native receipt was lost", async () => {
    vi.useFakeTimers();
    const ui = fixture([{ op: "move", x: 30, y: 20 }], { uncertain: true });
    const { update, end } = say(ui);
    update("Move the mouse");
    await vi.advanceTimersByTimeAsync(120);
    await end("Move the mouse here");
    expect(ui.panel.state.phase).toBe("error");
    expect(ui.inputs).toHaveLength(1);
    expect(ui.requests).toHaveLength(1);
  });
});

describe("SideDive display execution", () => {
  it("peeks with a thumbnail, scrolls global negative coordinates and verifies a new picture after typing", async () => {
    const text = "DISPLAY CHECK";
    const ui = fixture([
      { op: "click", x: 440, y: 90 },
      { op: "scroll", x: 100, y: 50, dy: -360 },
      { op: "type", text },
      request => {
        expect(request.desktop?.image).toBe(image(`Display 2: Field contains ${text}`));
        expect(request.displayHistory?.some(row => row.command.op === "type" && row.result === "sent")).toBe(true);
        return { op: "done", basis: ["type"], text: "The text field shows DISPLAY CHECK." };
      },
    ]);

    await ui.panel.submit("On the other display, scroll to the text field and type DISPLAY CHECK.");

    expect(ui.peeks).toEqual([2]);
    expect(ui.inputs.map(({ action }) => action)).toEqual(["scroll", "type"]);
    expect(ui.inputs[0]).toMatchObject({ displayID: 2, x: -600, y: -200, dy: -360, dx: 0, inputRevision: 8 });
    expect(ui.inputs[1]).toMatchObject({ displayID: 2, text });
    expect(ui.inputs[1].revision).toBeGreaterThan(ui.inputs[0].revision);
    expect(ui.requests.map(request => request.desktop?.layout.activeDisplayID)).toEqual([1, 2, 2, 2]);
    expect(ui.requests[2].desktop?.image).toBe(image("Display 2: Scrolled to the focused text field"));
    expect(JSON.stringify(ui.wireMessages.at(-1))).toContain(image(`Display 2: Field contains ${text}`));
    expect(ui.panel.state).toMatchObject({ phase: "done", caption: "", reply: { text: "The text field shows DISPLAY CHECK." } });
    ui.expectDisplayOnly();
  });

  const launch = { op: "open_app", name: "示例笔记" } as const;

  it.each([["drag_destination_changed", "drag_destination_changed"], ["private_value", "unknown"]])(
    "reports only known causes of an uncertain drag (%s)", async (reason, expected) => {
      const ui = fixture([]);
      const signal = new AbortController().signal, origin = await ui.next(signal, "test");
      ui.desktopInput.mockResolvedValueOnce({ ok: false, dispatch: "uncertain", reason });
      const observed = vi.fn();
      const result = await ui.display.execute({ step: { op: "drag", from: [10, 10], to: [50, 50] }, points: [],
        input: { action: "drag", x: 10, y: 10, toX: 50, toY: 50, inputRevision: 8, displayID: 1, generation: 3, revision: 1 } },
        origin!, signal, "test", async () => {}, () => true, observed);
      expect(result.dispatch).toBe("uncertain");
      expect(observed).toHaveBeenCalledExactlyOnceWith(expect.any(Number), "uncertain", expected);
    });

  it.each(["sent", "uncertain", "denied"])("timestamps only a real dispatch and keeps its final %s outcome", async outcome => {
    const ui = fixture([], { unconfirmedLaunch: outcome === "uncertain" });
    const signal = new AbortController().signal, origin = await ui.next(signal, "test");
    const observed = vi.fn(() => { throw Error("telemetry unavailable"); });
    const before = Date.now();
    const result = await ui.display.execute({ step: launch, points: [],
      input: { action: "open_app", name: launch.name, inputRevision: 8, displayID: 1, generation: 3, revision: 1 } },
      origin!, signal, "test", async () => {}, () => outcome !== "denied", observed);
    if (outcome === "denied") {
      expect(observed).not.toHaveBeenCalled();
      expect(ui.desktopInput).not.toHaveBeenCalled();
      expect(result.dispatch).toBe("not_sent");
    } else {
      expect(observed).toHaveBeenCalledExactlyOnceWith(expect.any(Number), outcome);
      expect(observed.mock.calls[0][0]).toBeGreaterThanOrEqual(before);
      expect(result.dispatch).toBe(outcome);
    }
  });

  it.each([1, 2, undefined, -2, 3.5, 0x1_0000_0000])(
    "follows only valid native foreground evidence (%s) and rebinds the next action to a new frame", async id => {
      const ui = fixture([launch, click, { op: "done", basis: ["click"], text: "Checked" }]);
      ui.desktopInput.mockImplementationOnce(async input => {
        ui.inputs.push(input);
        return dispatchSchema.parse({ ok: true, dispatch: "sent", afterMs: 201, foreground: true, foregroundDisplayID: id });
      });
      await ui.panel.submit("Open an application and select its control.");
      const expected = id === 2 ? 2 : 1;
      expect(ui.requests[1].desktop?.layout.activeDisplayID).toBe(expected);
      expect(ui.inputs.map(row => [row.action, row.displayID])).toEqual([["open_app", 1], ["click", expected]]);
      expect(ui.inputs[1].generation).toBe(id === 2 ? 4 : 3);
      expect(ui.peeks).toEqual([]);
    });

  it.each([true, false])("foregrounds a named app via the checked receiver and reads the new display (cold=%s)", async cold => {
    const ui = fixture([launch, { op: "done", basis: ["open_app"], text: "The app is open." }], { cold });
    await ui.panel.submit("Open 示例笔记.");
    expect(ui.inputs).toEqual([{ action: "open_app", name: launch.name, inputRevision: 8, displayID: 1, generation: 3, revision: 1 }]);
    expect(ui.requests[1].desktop?.image).toBe(image("Display 1: Fixture in front"));
    expect(ui.requests[1].feedback).toContain("verified");
    expect(ui.panel.state.phase).toBe("done");
    ui.expectDisplayOnly();
  });

  it("does not accept an unlaunched receiver for coordinate input", async () => {
    const ui = fixture([click, { op: "ask", text: "Which button?" }], { cold: true });
    await ui.panel.submit("Click the gray button.");
    expect(ui.inputs).toHaveLength(0);
    expect(ui.requests[1].displayHistory?.[0].result).toBe("not_sent");
  });

  it("cannot use bringing an app forward as a settings change", async () => {
    const ui = fixture([launch, { op: "done", basis: ["click"], text: "I enabled the setting." }, { op: "ask", text: "Which account?" }]);
    await ui.panel.submit("Enable notifications in 示例笔记.");
    expect(ui.inputs).toHaveLength(1);
    expect(ui.requests[2].feedback).toContain("Unverified");
    expect(ui.panel.state.phase).not.toBe("done");
  });

  it("reports no in-app actions when only activation is verified and the closing messages are unsupported", async () => {
    const ui = fixture([launch, { op: "done", basis: ["click"], text: "I enabled the setting." },
      { op: "done", basis: ["click"], text: "The setting was enabled." },
      { op: "ask", text: "I opened the app but sent no input inside it. Which setting?" }]);
    await ui.panel.submit("Enable notifications in 示例笔记.");
    expect(ui.inputs.map(v => v.action)).toEqual(["open_app"]);
    expect(ui.requests[2].feedback).toContain("Only app activation was confirmed");
    expect(ui.states.some(state => state.phase === "done")).toBe(false);
    expect(ui.panel.state.phase).toBe("waiting");
    expect(ui.panel.state.reply?.text).toContain("no input inside");
    expect(ui.panel.state.caption).toBe("");
    expect(ui.panel.state.reply?.text).not.toContain("may have reached");
    ui.expectDisplayOnly();
  });

  it("keeps a real clarification and discloses the actual partial result to the planner", async () => {
    const ui = fixture([launch, { op: "done", basis: ["click"], text: "I enabled the setting." },
      { op: "ask", text: "That item is not visible. Which project did you mean?" }]);
    await ui.panel.submit("Enable notifications in 示例笔记.");
    expect(ui.requests[2].feedback).toContain("Only app activation was confirmed");
    expect(ui.panel.state.phase).toBe("waiting");
    expect(ui.panel.state.reply?.text).toBe("That item is not visible. Which project did you mean?");
    expect(ui.inputs.map(v => v.action)).toEqual(["open_app"]);
  });

  it("does not claim a pending delivery if no input was sent", async () => {
    const ui = fixture([
      ...Array.from({ length: 3 }, (): DisplayCommand => ({ op: "done", basis: ["click"], text: "I clicked the button." })),
      { op: "ask", text: "No desktop input was sent. Where is the button?" },
    ]);
    await ui.panel.submit("Click the button.");
    expect(ui.inputs).toHaveLength(0);
    expect(ui.panel.state.phase).toBe("waiting");
    expect(ui.panel.state.reply?.text).toContain("No desktop input was sent");
    expect(ui.panel.state.reply?.text).not.toContain("may have reached");
  });

  it("preserves actual input after activation when the result is inconclusive", async () => {
    const ui = fixture([launch, click,
      ...Array.from({ length: 3 }, (): DisplayCommand => ({ op: "done", text: "Please open the settings." })),
      { op: "ask", text: "Which setting do you mean?" }]);
    await ui.panel.submit("Enable notifications in 示例笔记.");
    expect(ui.inputs.map(v => v.action)).toEqual(["open_app","click"]);
    expect(ui.panel.state.phase).not.toBe("done");
    expect(ui.panel.state.reply?.text).not.toContain("no input inside");
    expect(ui.panel.state.reply?.text).not.toContain("No desktop input was sent");
  });

  it.each([true, false])("preserves the clarification the model confirmed without in-app actions, launch=%s", async activate => {
    const text = "当前列表里找不到目标。按您的要求，我没有操作其他项目。";
    const ui = fixture([...(activate ? [launch] : []), { op: "ask", text }]);
    await ui.panel.submit("打开指定项目并开启提醒。");
    expect(ui.panel.state.phase).toBe("waiting");
    expect(ui.panel.state.caption).toBe("");
    expect(ui.panel.state.reply?.text).toBe(text);
    expect(ui.states.some(s => s.phase === "done")).toBe(false);
    expect(ui.inputs.map(v => v.action)).toEqual(activate ? ["open_app"] : []);
    expect(ui.requests).toHaveLength(activate ? 2 : 1);
    ui.expectDisplayOnly();
  });

  it("keeps an unsupported success claim out of a reviewed clarification", async () => {
    const ui = fixture([launch, { op: "observe", review: true },
      { op: "done", basis: ["click"], text: "I enabled the setting." }, { op: "ask", text: "Which account?" }]);
    await ui.panel.submit("Enable notifications in 示例笔记.");
    expect(ui.panel.state.phase).toBe("waiting");
    expect(ui.panel.state.reply?.text).toBe("Which account?");
    expect(ui.states.some(s => s.caption === "I enabled the setting." || s.reply?.text === "I enabled the setting.")).toBe(false);
    expect(ui.inputs.map(v => v.action)).toEqual(["open_app"]);
  });

  it("does not carry a clarification review past another dispatch", async () => {
    const ui = fixture([launch, { op: "observe", review: true },
      click, { op: "observe", review: true }, { op: "ask", text: "Which account?" }]);
    await ui.panel.submit("Enable notifications in 示例笔记.");
    expect(ui.panel.state.phase).toBe("waiting");
    expect(ui.panel.state.reply?.text).toBe("Which account?");
    expect(ui.inputs.map(v => v.action)).toEqual(["open_app","click"]);
  });

  it("does not type, retry or claim completion after a launch without frontmost proof", async () => {
    const ui = fixture([launch, launch, { op: "type", text: "private" }], { unconfirmedLaunch: true });
    await ui.panel.submit("Open 示例笔记 and type private.");
    expect(ui.inputs.map(s => s.action)).toEqual(["open_app"]);
    expect(ui.requests).toHaveLength(1);
    expect(ui.panel.state.phase).not.toBe("done");
    expect(ui.appTrace.mock.calls).toEqual([
      ["app_target", "verified", { targetMs: expect.any(Number) }],
      ["app_access", "granted", { accessMs: expect.any(Number) }],
      ["app_dispatch", "sent", { dispatchMs: expect.any(Number), foreground: 0 }],
    ]);
  });

  it("does not launch if the user intervenes or requests guidance only", async () => {
    const first = fixture([launch, { op: "ask", text: "May I continue?" }], { changeAfterHit: true });
    await first.panel.submit("Open 示例笔记.");
    expect(first.desktopTarget).toHaveBeenCalledOnce();
    expect(first.inputs).toHaveLength(0);
    const instruction = "Only show me how to open 示例笔记. Do not take any action.";
    const second = fixture([{ op: "done", basis: ["view"], text: "Select the app from the Dock." }]);
    await second.panel.submit(instruction);
    expect(second.inputs).toHaveLength(0);
    expect(second.requests[0].instruction).toBe(instruction);
    expect(JSON.stringify(second.wireMessages[0])).toContain(instruction);
    expect(second.panel.state.phase).toBe("done");
  });

  it("rechecks a launch interrupted by user input without guessing a different app name", async () => {
    const ui = fixture([launch, launch, { op: "done", basis: ["open_app"], text: "The app is open." }]);
    ui.desktopTarget.mockResolvedValueOnce({ ok: false, reason: "user_input_changed" });
    await ui.panel.submit("Open 示例笔记.");
    expect(ui.requests[1].feedback).toContain("user interacted");
    expect(ui.requests[1].feedback).not.toContain("app name");
    expect(ui.inputs.map(i => i.action)).toEqual(["open_app"]);
    expect(ui.panel.state.phase).toBe("done");
  });

  it.each([launch, click, { op: "type", text: "draft" } as const])(
    "drops a reserved $op on takeover, then reads a fresh screen after release", async proposal => {
      const ui = fixture([proposal, { op: "ask", text: "Use the new selection?" }]);
      let finishLookup!: (target: Receiver) => void;
      ui.desktopTarget.mockReturnValueOnce(new Promise<Receiver>(resolve => { finishLookup = resolve; }));
      const active = ui.panel.submit("Work with my selection", true);
      await vi.waitFor(() => expect(ui.desktopTarget).toHaveBeenCalledOnce());
      ui.panel.input("input", { kind: "input", edge: "down", inputRevision: 9,
        buttonsDown: true, keysDown: false, pointerInputAt: 1, inputAt: 1 });
      finishLookup(receiver);
      await new Promise(resolve => setImmediate(resolve));
      expect(ui.requests).toHaveLength(1);
      expect(ui.panel.state).toMatchObject({ phase: "paused", busy: true });
      expect(ui.panel.state.caption).not.toContain("may have reached");
      ui.repaint("Manual selection");
      ui.panel.input("input", { kind: "input", edge: "up", inputRevision: 10,
        buttonsDown: false, keysDown: false, pointerInputAt: 2, inputAt: 2 });
      await active;
      expect(ui.inputs).toHaveLength(0);
      expect(ui.requests).toHaveLength(2);
      expect(ui.requests[1].submissionID).toBe(ui.requests[0].submissionID);
      expect(ui.requests[1].desktop?.image).toBe(image("Display 1: Manual selection"));
      expect(ui.requests[1].displayHistory).toEqual([]);
      expect(ui.panel.state.phase).toBe("waiting");
    });

  it("never resumes a stopped reservation or reports an uncertain delivery during lookup", async () => {
    const ui = fixture([launch]);
    let finishLookup!: (target: Receiver) => void;
    ui.desktopTarget.mockReturnValueOnce(new Promise<Receiver>(resolve => { finishLookup = resolve; }));
    const active = ui.panel.submit("Open the app", true);
    await vi.waitFor(() => expect(ui.desktopTarget).toHaveBeenCalledOnce());
    ui.panel.stop("task");
    finishLookup(receiver);
    await active;
    expect(ui.requests).toHaveLength(1);
    expect(ui.inputs).toHaveLength(0);
    expect(ui.panel.state.caption).not.toContain("may have reached");
  });

  it("waits for the end of a burst of physical input before a single fresh decision", async () => {
    const ui = fixture([click, { op: "ask", text: "Continue?" }]);
    let finishLookup!: (target: Receiver) => void;
    ui.desktopTarget.mockReturnValueOnce(new Promise<Receiver>(resolve => { finishLookup = resolve; }));
    const active = ui.panel.submit("Update this selection", true);
    await vi.waitFor(() => expect(ui.desktopTarget).toHaveBeenCalledOnce());
    vi.useFakeTimers();
    try {
      ui.panel.input("key", { kind: "key", edge: "up", inputRevision: 9,
        buttonsDown: false, keysDown: false, keyAt: 1, inputAt: 1 });
      finishLookup(receiver);
      await vi.advanceTimersByTimeAsync(pauseTime.key - 1);
      for (const rev of [10, 11, 12]) {
        ui.panel.input("input", { kind: "input", edge: "scroll", inputRevision: rev,
          buttonsDown: false, keysDown: false, keyAt: 1, pointerInputAt: rev, inputAt: rev });
        await vi.advanceTimersByTimeAsync(pauseTime.input - 1);
        expect(ui.requests).toHaveLength(1);
      }
      await vi.advanceTimersByTimeAsync(1);
      await active;
      expect(ui.requests).toHaveLength(2);
      expect(ui.inputs).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns a withdrawn native offer before dispatch without misreporting a network failure", async () => {
    const receipt = vi.fn(async () => true);
    const ui = fixture([launch, { op: "ask", text: "Next?" }], { nativeSession: { valid: () => false, receipt } });
    await ui.panel.submit("Open an application");
    expect(receipt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ op: "open_app" }), false, "stale_observation");
    expect(ui.desktopInput).not.toHaveBeenCalled();
    expect(ui.panel.state.phase).toBe("waiting");
  });

  it("reports a measured foreground timeout to the live peer without replaying the launch", async () => {
    const receipt = vi.fn(async () => true);
    const ui = fixture([launch, { op: "ask", text: "Next?" }], { nativeSession: { valid: () => true, receipt } });
    ui.desktopInput.mockResolvedValueOnce({ ok: false, dispatch: "uncertain", reason: "application_not_frontmost" });
    await ui.panel.submit("Open an application");
    expect(receipt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ op: "open_app" }), false, "application_not_frontmost");
    expect(ui.desktopInput).toHaveBeenCalledOnce();
    expect(ui.panel.state.phase).toBe("waiting");
  });
  it("does not convert an incomplete success receipt into a measured focus failure", async () => {
    const receipt = vi.fn(async () => true);
    const ui = fixture([launch, click], { unconfirmedLaunch: true, nativeSession: { valid: () => true, receipt } });
    await ui.panel.submit("Open an application");
    expect(receipt).not.toHaveBeenCalled();
    expect(ui.requests).toHaveLength(1);
    expect(ui.inputs.map(i => i.action)).toEqual(["open_app"]);
    expect(ui.panel.state.phase).not.toBe("done");
  });

  it("does not dispatch the next input without a time boundary for the focused window", async () => {
    const receipt = vi.fn(async () => true);
    const ui = fixture([launch, click], { nativeSession: { valid: () => true, receipt } });
    ui.desktopInput.mockResolvedValueOnce({ ok: true, dispatch: "sent", foreground: true });
    await ui.panel.submit("Open an application");
    expect(receipt).not.toHaveBeenCalled();
    expect(ui.requests).toHaveLength(1);
    expect(ui.desktopInput).toHaveBeenCalledOnce();
  });

  it("keeps an unknown launch result pending, without automatic continuation", async () => {
    const receipt = vi.fn(async () => true);
    const ui = fixture([launch, click], { uncertain: true, nativeSession: { valid: () => true, receipt } });
    await ui.panel.submit("Open an application");
    expect(receipt).not.toHaveBeenCalled();
    expect(ui.requests).toHaveLength(1);
    expect(ui.desktopInput).toHaveBeenCalledOnce();
  });

  it.each(["application_ambiguous", "application_not_found", "application_unavailable"])(
    "reports a definite launch miss (%s) and leaves the next operation to the native model", async reason => {
      const receipt = vi.fn(async () => true);
      const ui = fixture([launch, click, { op: "ask", text: "Next?" }], { nativeSession: { valid: () => true, receipt } });
      ui.desktopTarget.mockResolvedValueOnce({ ok: false, reason });
      await ui.panel.submit("Open a local app");
      expect(receipt.mock.calls).toEqual([[expect.objectContaining({ op: "open_app" }), false, reason],
        [expect.objectContaining({ op: "click" }), true]]);
      expect(ui.inputs.map(i => i.action)).toEqual(["click"]);
    });

  it.each(["application_identity_changed", "desktop_picture_changed", "application_not_found"])(
    "distinguishes failed activation from an unknown name for %s", async reason => {
      const ui = fixture([launch, launch, launch, { op: "ask", text: "Which application?" }]);
      ui.desktopTarget.mockResolvedValue({ ok: false, reason });
      await ui.panel.submit("Open 示例笔记.");
      expect(ui.inputs).toHaveLength(0);
      expect(ui.panel.state.phase).toBe("waiting");
      expect(ui.requests[3].feedback).toContain(reason);
      expect(ui.requests[3].displayHistory?.map(row => row.reason)).toEqual([reason, reason, reason]);
    });

  it.each([["accessibility_denied", "device control"], ["screen_recording_denied", "record the screen"]])(
    "names only the missing macOS permission when the helper reports %s", async (reason, label) => {
      const ui = fixture([launch, click]);
      ui.desktopTarget.mockResolvedValue({ ok: false, reason });
      await ui.panel.submit("Open 示例笔记.");
      expect(ui.inputs).toHaveLength(0);
      expect(ui.requests).toHaveLength(1);
      expect(ui.panel.state.caption).toContain(label);
      expect(ui.panel.state.caption).not.toContain("installed name");
    });

  it.each(["target", "input"] as const)("rechecks a rejected %s, opens settings only on request and retires stale actions", async stage => {
    const readControlPermissions = vi.fn(async () => limited);
    const manageControlPermissions = vi.fn(async () => true);
    const ui = fixture([click, click], { readControlPermissions, manageControlPermissions });
    if (stage === "target") ui.desktopTarget.mockResolvedValueOnce({ ok: false, reason: "access_denied" });
    else ui.desktopInput.mockResolvedValueOnce({ ok: false, dispatch: "not_sent", reason: "accessibility_denied" });
    await ui.panel.submit("Click the button");
    expect(readControlPermissions).toHaveBeenCalledOnce();
    expect(ui.panel.state).toMatchObject({ phase: "error", busy: false, controlPermissionId: 1 });
    expect(ui.panel.state.caption).toContain("selected apps");
    await ui.panel.controlPermissions(0, true);
    expect(manageControlPermissions).not.toHaveBeenCalled();
    await ui.panel.controlPermissions(1, true);
    expect(ui.panel.state.controlPermissionId).toBe(1);
    readControlPermissions.mockResolvedValue(granted);
    await ui.panel.controlPermissions(1, false);
    expect(ui.panel.state.phase).toBe("ready");
    expect(ui.panel.state.controlPermissionId).toBeUndefined();
    await ui.panel.controlPermissions(1, true);
    expect(manageControlPermissions).toHaveBeenCalledOnce();
    expect(ui.requests).toHaveLength(1);
    expect(ui.inputs).toEqual([]);
  });

  it("allows another command within the selected apps after a native denial without requiring a broader grant", async () => {
    const readControlPermissions = vi.fn(async () => limited);
    const manageControlPermissions = vi.fn();
    const ui = fixture([click, click, { op: "ask", text: "Which tab?" }], { readControlPermissions, manageControlPermissions });
    ui.desktopTarget.mockResolvedValueOnce({ ok: false, reason: "accessibility_denied" });
    await ui.panel.submit("Click in the first app");
    expect(ui.panel.state.controlPermissionId).toBe(1);
    expect(ui.inputs).toHaveLength(0);
    await ui.panel.submit("Click in the selected app");
    expect(ui.inputs).toHaveLength(1);
    expect(ui.panel.state.controlPermissionId).toBeUndefined();
    expect(ui.panel.state.reply?.text).toBe("Which tab?");
    expect(manageControlPermissions).not.toHaveBeenCalled();
    expect(readControlPermissions).toHaveBeenCalledOnce();
  });

  it("preserves the native refusal when the agent reports a grant and the user dismisses the guide", async () => {
    const readControlPermissions = vi.fn(async () => granted);
    const manageControlPermissions = vi.fn(async () => false);
    const ui = fixture([click], { readControlPermissions, manageControlPermissions });
    ui.desktopTarget.mockResolvedValueOnce({ ok: false, reason: "accessibility_denied" });
    await ui.panel.submit("Click the button");
    expect(ui.panel.state.caption).toContain("mouse and keyboard");
    await ui.panel.controlPermissions(1, true);
    expect(ui.panel.state.caption).toContain("mouse and keyboard");
    expect(ui.panel.state.controlPermissionId).toBe(1);
    expect(readControlPermissions).toHaveBeenCalledOnce();
    expect(ui.inputs).toEqual([]);
  });

  it("does not let a delayed permission response replace a later task or reopen an old guide", async () => {
    let settle!: (state: SideDivePermissions) => void;
    const readControlPermissions = vi.fn(() => new Promise<SideDivePermissions>(resolve => { settle = resolve; }));
    const manageControlPermissions = vi.fn();
    const ui = fixture([click, { op: "ask", text: "Which tab?" }], { readControlPermissions, manageControlPermissions });
    ui.desktopTarget.mockResolvedValueOnce({ ok: false, reason: "accessibility_denied" });
    const previous = ui.panel.submit("Click the button");
    await vi.waitFor(() => expect(readControlPermissions).toHaveBeenCalledOnce());
    await ui.panel.submit("Another question");
    settle(limited);
    await previous;
    expect(ui.panel.state.reply?.text).toBe("Which tab?");
    expect(ui.panel.state.controlPermissionId).toBeUndefined();
    await ui.panel.controlPermissions(1, true);
    expect(manageControlPermissions).not.toHaveBeenCalled();
  });

  it.each([
    [granted, "target_unavailable"],
    [limited, "desktop_target_unavailable"],
    [limited, "keyboard_target_unavailable"],
  ] as const)("does not infer a denial from a missed target or probe a delivered action (%o, %s)", async (access, reason) => {
    const readControlPermissions = vi.fn(async () => access);
    const ui = fixture([click, click, { op: "ask", text: "Which tab?" }],
      { readControlPermissions, manageControlPermissions: vi.fn() });
    ui.desktopTarget.mockResolvedValueOnce({ ok: false, reason });
    await ui.panel.submit("Click the button");
    expect(readControlPermissions).toHaveBeenCalledOnce();
    expect(ui.inputs).toHaveLength(1);
    expect(ui.panel.state.reply?.text).toBe("Which tab?");
    expect(ui.states.every(s => s.controlPermissionId == null)).toBe(true);
  });

  it("distinguishes keyboard and mouse denial and keeps the button available after a Settings failure", async () => {
    const readControlPermissions = vi.fn(async () => granted);
    const manageControlPermissions = vi.fn(async () => { throw Error("launch failed"); });
    const ui = fixture([click], { readControlPermissions, manageControlPermissions });
    ui.desktopTarget.mockResolvedValueOnce({ ok: false, reason: "accessibility_denied" });
    await ui.panel.submit("Click the button");
    expect(ui.panel.state.caption).toContain("mouse and keyboard");
    await ui.panel.controlPermissions(1, true);
    expect(ui.panel.state.caption).toContain("Couldn’t open");
    expect(ui.panel.state.controlPermissionId).toBe(1);
    ui.panel.stop();
    await ui.panel.controlPermissions(1, true);
    expect(manageControlPermissions).toHaveBeenCalledOnce();
    expect(ui.panel.state.controlPermissionId).toBeUndefined();
  });

  it.each(["empty", "exception"])("reports desktop status without guessing a missing permission when observation fails (%s)", async failure => {
    const ui = fixture([]);
    if (failure === "empty") ui.next.mockResolvedValueOnce(undefined);
    else ui.next.mockRejectedValueOnce(new Error("internal detail"));
    await ui.panel.submit("Read the screen.");
    expect(ui.requests).toHaveLength(0);
    expect(ui.inputs).toHaveLength(0);
    expect(ui.states.some(state => state.caption === "Checking the screen…")).toBe(true);
    expect(ui.panel.state.phase).toBe("error");
    expect(ui.panel.state.caption).toContain("desktop");
    expect(ui.panel.state.caption).not.toMatch(/permission|window|internal detail/i);
  });

  it.each(["application_blocked", "access_denied", "protected_system_surface", "application_launch_failed"])(
    "reports %s to the model and dispatches only its next explicit choice", async reason => {
      const ui = fixture([launch, click, { op: "ask", text: "Which window?" }]);
      ui.desktopTarget.mockResolvedValueOnce({ ok: false, reason });
      await ui.panel.submit("Open the window.");
      expect(ui.requests[1].displayHistory?.at(-1)).toMatchObject({ result: "not_sent", reason });
      expect(ui.requests[1].feedback).toContain(reason);
      expect(ui.requests).toHaveLength(3);
      expect(ui.inputs.map(v => v.action)).toEqual(["click"]);
      expect(ui.panel.state.reply?.text).toBe("Which window?");
    });

  it.each([
    { op: "scroll", x: 100, y: 50, dy: -300 },
    { op: "drag", from: [100, 75], to: [300, 150] },
    { op: "key", key: "tab" },
    { op: "type", text: "notes" },
  ] satisfies DisplayCommand[])("returns a receipt and picture for $op without an effect judgement", async command => {
    const ui = fixture([command, { op: "ask", text: "Which tab?" }]);
    await ui.panel.submit("Use the control.");
    expect(ui.inputs.map(i => i.action)).toEqual([command.op]);
    expect(ui.requests).toHaveLength(2);
    const delivered = ui.requests[1].displayHistory?.[0];
    expect(delivered).toMatchObject({ result: "sent", receipt: 1 });
    expect(delivered).not.toHaveProperty("effect");
    const wire = JSON.stringify(ui.wireMessages[1]);
    expect(wire).not.toMatch(/"effect"|No clear movement|Pixels changed|away from the target/u);
    expect(wire).toContain(ui.requests[1].desktop!.image);
  });

  it("allows the model to observe again and request a scroll on a different pane", async () => {
    const scroll = { op: "scroll" as const, x: 100, y: 50, dy: -300 };
    const done = { op: "done" as const, text: "I scrolled down." };
    const ui = fixture([scroll, { op: "observe" }, done, { ...scroll, x: 220 }, { ...done, basis: ["scroll"] }]);
    await ui.panel.submit("Scroll the list down.");
    expect(ui.requests[3].feedback).toContain("Unverified");
    expect(ui.inputs.map(i => i.x)).toEqual([200, 440]);
    expect(ui.panel.state.phase).toBe("done");
  });

  it.each([true, false])("checks the scrollbar independently of pointer animation (moved=%s)", async moved => {
    const scroll = { op: "scroll", x: 100, y: 50, dy: -200 } as const;
    const ui = fixture([scroll, { op: "done", basis: moved ? ["scroll"] : undefined, text: "I scrolled down." }, { op: "ask", text: "Which pane?" }]);
    const scrollPosition = { axis: "y", before: 0, after: moved ? 0.6 : 0 };
    ui.desktopInput.mockResolvedValueOnce({ ok: true, dispatch: "sent", afterMs: 201, scrollPosition } as
      Awaited<ReturnType<typeof ui.desktopInput>>);
    await ui.panel.submit("Scroll the list down.");
    expect(ui.desktopInput).toHaveBeenCalledOnce();
    expect(ui.requests[1].displayHistory?.[0]).toMatchObject({ scrollPosition, receipt: 1 });
    const messages = ui.wireMessages[1] as { role: string; content: { text: string }[] }[];
    const payload = JSON.parse(messages.find(m => m.role === "user")!.content[0].text);
    expect(payload.previous[0].scrollPosition).toEqual(scrollPosition);
    expect(ui.panel.state.phase).toBe(moved ? "done" : "waiting");
    if (!moved) expect(ui.requests[2].feedback).toContain("Unverified");
  });

  it.each([
    ["up", 0, 360, "top"], ["down", 1, -360, "bottom"],
    ["right", 1, -360, "right"], ["left", 0, 360, "left"],
  ] as const)("reports the sent direction %s and observed boundary without automatically reversing", async (direction, at, delta, edge) => {
    const vertical = direction === "up" || direction === "down";
    const dx = vertical ? 0 : delta, dy = vertical ? delta : 0;
    const ui = fixture([{ op: "scroll", x: 100, y: 60, dx, dy }, { op: "ask", text: "Which row?" }]);
    const scrollPosition = { axis: vertical ? "y" : "x", before: at, after: at };
    ui.desktopInput.mockResolvedValueOnce({ ok: true, dispatch: "sent", afterMs: 201, scrollPosition } as
      Awaited<ReturnType<typeof ui.desktopInput>>);
    await ui.panel.submit("Scroll the list " + direction);
    expect(ui.desktopInput).toHaveBeenCalledOnce();
    expect(ui.requests[1].feedback).toContain("Wheel direction: " + direction);
    expect(ui.requests[1].feedback).toContain("stayed at " + at + " (normally the " + edge);
    expect(ui.requests[1].feedback).not.toContain("Pixels changed");
    const body = JSON.stringify(ui.wireMessages[1]);
    expect(body).toContain("Wheel direction: " + direction);
    expect(ui.panel.state.phase).toBe("waiting");
  });

  it("uses the model's subsequent down command after an up gesture at the top, without inventing an extra gesture", async () => {
    const ui = fixture([{ op: "scroll", x: 100, y: 50, dy: 360 },
      { op: "scroll", x: 107, y: 80, direction: "down", pixels: 235 },
      { op: "done", basis: ["scroll"], text: "Scrolled down." }]);
    for (const after of [0, 0.5]) ui.desktopInput.mockImplementationOnce(async () => ({
      ok: true, dispatch: "sent", afterMs: ui.next.mock.calls.length * 100 + 10, scrollPosition: { axis: "y", before: 0, after },
    } as Awaited<ReturnType<typeof ui.desktopInput>>));
    await ui.panel.submit("Scroll down.");
    expect(ui.desktopInput).toHaveBeenCalledTimes(2);
    expect(ui.desktopInput.mock.calls[1][0]).toMatchObject({ action: "scroll", dy: -235, dx: 0, x: 214, y: 160 });
    expect(ui.requests[2].feedback).toContain("0 to 0.5");
    expect(ui.requests[2].feedback).not.toContain("No clear movement");
    expect(ui.panel.state.phase).toBe("done");
    ui.expectDisplayOnly();
  });

  it.each([
    ["down", 0, "start", false], ["up", 0, "start", true],
    ["down", 1, "end", true], ["up", 1, "end", false],
    ["right", 0, "start", false], ["left", 1, "end", false],
    ["right", 1, "end", true], ["left", 0, "start", true],
  ] as const)("keeps the %s wheel direction across inspection at %s, without reusing the old point", async (direction, position, edge, towardEdge) => {
    const vertical = direction === "up" || direction === "down";
    const ui = fixture([{ op: "scroll", x: 108, y: 51, direction, pixels: 360 },
      { op: "inspect" }, { op: "ask", text: "Which pane?" }], { inspectionScale: 2 });
    const scrollPosition = { axis: vertical ? "y" : "x", before: position, after: position };
    ui.desktopInput.mockResolvedValueOnce({ ok: true, dispatch: "sent", afterMs: 201, scrollPosition,
      scrollArea: [100, 40, 440, 402] } as Awaited<ReturnType<typeof ui.desktopInput>>);
    await ui.panel.submit("Scroll the list " + direction);
    expect(ui.desktopInput).toHaveBeenCalledOnce();
    expect(ui.requests[1].feedback).toContain(towardEdge ? "toward this edge" : "away from this edge");
    if (!towardEdge) expect(ui.requests[1].feedback).toContain("does not establish the opposite boundary");
    const packet = ui.wireMessages[2] as { role: string; content: { text: string }[] }[];
    const payload = JSON.parse(packet.find(m => m.role === "user")!.content[0].text);
    expect(payload.desktop.inspection).toBe(true);
    expect(payload.previous[0]).toMatchObject({ previousView: true, scrollPosition,
      wheel: { direction, edge, towardEdge } });
    expect(payload.previous[0].command).toEqual({ op: "scroll" });
    expect(JSON.stringify(payload)).not.toContain("[50,20,269,220]");
    expect(ui.requests[2].displayHistory?.[0].command).toMatchObject({ x: 108, y: 51 });
    ui.expectDisplayOnly();
  });

  it("does not infer a boundary from a fractional value or an unsent gesture", async () => {
    const ui = fixture([{ op: "scroll", x: 88, y: 140, dy: -360 },
      { op: "scroll", x: 130, y: 140, dy: 360 }, { op: "ask", text: "Which row?" }]);
    ui.desktopInput.mockResolvedValueOnce({ ok: true, dispatch: "sent", afterMs: 201,
      scrollPosition: { axis: "y", before: 0.999, after: 0.999 } } as Awaited<ReturnType<typeof ui.desktopInput>>);
    ui.desktopInput.mockResolvedValueOnce({ ok: false, dispatch: "not_sent", reason: "target_unavailable" } as
      Awaited<ReturnType<typeof ui.desktopInput>>);
    await ui.panel.submit("Scroll down.");
    const packet = ui.wireMessages[2] as { role: string; content: { text: string }[] }[];
    const payload = JSON.parse(packet.find(m => m.role === "user")!.content[0].text);
    expect(payload.previous[0].wheel).toEqual({ direction: "down" });
    expect(payload.previous[1].wheel).toBeUndefined();
    expect(ui.requests[1].feedback).not.toContain("this edge");
    expect(ui.desktopInput).toHaveBeenCalledTimes(2);
  });

  it("gives a zoomed planner verified pane bounds and clears its old picture after stale coordinates", async () => {
    const scroll = { op: "scroll", x: 108, y: 51, dy: -350 } as const;
    const ui = fixture([scroll, { op: "inspect" }, { ...scroll, grid: [488, 300] }, { ...scroll, x: 210, y: 95 },
      { op: "done", basis: ["scroll"], text: "Scrolled down." }], { inspectionScale: 2 });
    for (const after of [0, 0.6]) ui.desktopInput.mockImplementationOnce(async () => ({
      ok: true, dispatch: "sent", afterMs: ui.next.mock.calls.length * 100 + 10,
      scrollPosition: { axis: "y", before: 0, after }, scrollArea: [100, 40, 440, 402],
    } as Awaited<ReturnType<typeof ui.desktopInput>>));
    await ui.panel.submit("Scroll the list down");
    expect(ui.requests[2].feedback).toContain("[100,40,539,441]");
    expect(ui.requests[2].feedback).not.toContain("[50,20,269,220]");
    expect(ui.requests[3].freshVisual).toBe(true);
    expect(ui.requests[3].feedback).toContain("[100,40,539,441]");
    expect(ui.requests[3].displayHistory?.at(-1)).toMatchObject({ reason: "stale_coordinates" });
    const payload = JSON.parse((ui.wireMessages[3] as {content:{text:string}[]}[])[1].content[0].text);
    expect(payload.previous.filter((e: DisplayHistory) => e.command.op === "scroll")
      .map((e: DisplayHistory) => e.command)).toEqual([{op:"scroll"},{op:"scroll"}]);
    expect(ui.requests[4].freshVisual).toBeUndefined();
    expect(ui.desktopInput.mock.calls.map(([c])=>[c.x,c.y])).toEqual([[216,102],[210,95]]);
    expect(ui.panel.state.phase).toBe("done");
    ui.expectDisplayOnly();
  });

  it.each(["input", "repaint", "active", "other"] as const)(
    "retires rescaled pane information after %s", async change => {
      const scroll = { op: "scroll", x: 108, y: 51, dy: -350 } as const;
      const ui = fixture([scroll, current => {
        if (change === "input") ui.userInput();
        if (change === "repaint") current.desktop!.unchanged = () => false;
        if (change === "active") current.desktop!.current = () => false;
        return change === "other" ? { op: "peek", displayID: 2 } : { op: "inspect" };
      }, { op: "ask", text: "Which row?" }], { inspectionScale: 2 });
      ui.desktopInput.mockResolvedValueOnce({ok:true,dispatch:"sent",afterMs:201,scrollArea:[100,40,440,402],
        scrollPosition:{axis:"y",before:0,after:0}} as Awaited<ReturnType<typeof ui.desktopInput>>);
      await ui.panel.submit("Scroll down");
      expect(ui.requests[1].feedback).toContain("[50,20,269,220]");
      expect(ui.requests[2].feedback ?? "").not.toContain("[100,40,539,441]");
      expect(ui.desktopInput).toHaveBeenCalledOnce();
    });

  it("allows one independent review of an unmoved scroll pane before asking the user", async () => {
    const ui = fixture([{ op: "scroll", x: 108, y: 51, dy: -350 },
      { op: "observe", review: true, note: "Only the first six items are present." },
      { op: "scroll", x: 109, y: 84, direction: "down", pixels: 227 },
      { op: "done", basis: ["scroll"], text: "Scrolled down." }]);
    for (const after of [0, 0.7]) ui.desktopInput.mockImplementationOnce(async () => ({
      ok: true, dispatch: "sent", afterMs: ui.next.mock.calls.length * 100 + 10,
      scrollPosition: { axis: "y", before: 0, after }, scrollArea: [100, 40, 440, 402],
    } as Awaited<ReturnType<typeof ui.desktopInput>>));
    await ui.panel.submit("Scroll down.");
    expect(ui.desktopInput).toHaveBeenCalledTimes(2);
    expect(ui.desktopInput.mock.calls[1][0]).toMatchObject({ action: "scroll", dy: -227, dx: 0, x: 218, y: 168 });
    expect(ui.requests[2].freshVisual).toBe(true);
    expect(ui.requests[2].feedback).toContain("Review");
    expect(ui.requests[2].feedback).not.toContain("[50,20,269,220]");
    expect(ui.requests[2].displayHistory).toHaveLength(2);
    expect(ui.requests[2].displayNotes?.current).toEqual(["Only the first six items are present."]);
    expect(ui.requests[2].displayHistory?.[0]).toMatchObject({ result: "sent", scrollPosition: { before: 0, after: 0 } });
    expect(ui.requests[2].desktop).not.toBe(ui.requests[1].desktop);
    expect(ui.panel.state.phase).toBe("done");
    ui.expectDisplayOnly();
  });

  it.each([
    ["at start going right", 0, -330, true], ["at end going left", 1, 330, true],
    ["at start going left", 0, 330, false], ["at end going right", 1, -330, false],
    ["in the middle", 0.4, 330, false],
  ] as const)("respects a clarification %s without deciding where to scroll", async (_, at, dx, review) => {
    const ui = fixture([{ op: "scroll", x: 108, y: 51, dx, dy: 0 },
      review ? { op: "observe", review: true } : { op: "ask", text: "Which one?" },
      { op: "ask", text: "Which column do you mean?" }]);
    ui.desktopInput.mockResolvedValueOnce({ ok: true, dispatch: "sent", afterMs: 201,
      scrollPosition: { axis: "x", before: at, after: at }, scrollArea: [100, 40, 440, 402],
    } as Awaited<ReturnType<typeof ui.desktopInput>>);
    await ui.panel.submit("Scroll the list.");
    expect(ui.panel.state.phase).toBe("waiting");
    expect(ui.requests).toHaveLength(review ? 3 : 2);
    expect(ui.panel.state.reply?.text).toBe(review ? "Which column do you mean?" : "Which one?");
    expect(ui.desktopInput).toHaveBeenCalledOnce();
    ui.expectDisplayOnly();
  });

  it("does not review an ask again after a second deliberate but ineffective gesture", async () => {
    const ui = fixture([{ op: "scroll", x: 108, y: 51, dy: -350 }, { op: "observe", review: true },
      { op: "scroll", x: 110, y: 60, dy: -230 }, { op: "ask", text: "Which pane?" }]);
    for (let i = 0; i < 2; i++) ui.desktopInput.mockImplementationOnce(async () => ({
      ok: true, dispatch: "sent", afterMs: ui.next.mock.calls.length * 100 + 10,
      scrollPosition: { axis: "y", before: 0, after: 0 }, scrollArea: [100, 40, 440, 402],
    } as Awaited<ReturnType<typeof ui.desktopInput>>));
    await ui.panel.submit("Scroll down.");
    expect(ui.requests).toHaveLength(4);
    expect(ui.panel.state.phase).toBe("waiting");
    expect(ui.panel.state.reply?.text).toBe("Which pane?");
    expect(ui.desktopInput).toHaveBeenCalledTimes(2);
  });

  it("reports a verified pane for the immediate new picture only, without leaking desktop coordinates", async () => {
    const ui = fixture([{ op: "scroll", x: 100, y: 50, dy: -300 }, { op: "observe" }, { op: "ask", text: "Which tab?" }]);
    const scrollPosition = { axis: "y", before: 0, after: 0 };
    ui.desktopInput.mockResolvedValueOnce({ ok: true, dispatch: "sent", afterMs: 201, scrollPosition,
      scrollArea: [100, 40, 440, 402] } as Awaited<ReturnType<typeof ui.desktopInput>>);
    await ui.panel.submit("Scroll down.");
    expect(ui.requests[1].feedback).toContain("[50,20,269,220]");
    expect(ui.requests[2].feedback ?? "").not.toContain("[50,20,269,220]");
    expect(JSON.stringify(ui.wireMessages)).not.toContain("100,40,440,402");
    expect(ui.desktopInput).toHaveBeenCalledOnce();
  });

  it("drops invalid or cross-axis scrollbar observations without losing a sent receipt", async () => {
    const sent = { ok: true, dispatch: "sent", afterMs: 201 } as const;
    for (const invalid of [{ axis: "y", before: 0, after: 1.01 }, { axis: "x", before: -0.1, after: 0 },
      { axis: "y", before: true, after: 0 }, { axis: "x", before: 0, after: 1, value: "not a position" }]) {
      const parsed = dispatchSchema.parse({ ...sent, scrollPosition: invalid });
      expect(parsed).toMatchObject(sent);
      expect(parsed.ok && parsed.scrollPosition).toBeUndefined();
    }
    const ui = fixture([{ op: "scroll", x: 100, y: 50, dy: -200 }, { op: "ask", text: "Which pane?" }]);
    ui.desktopInput.mockResolvedValueOnce({ ...sent, scrollPosition: { axis: "x", before: 0, after: 1 } } as
      Awaited<ReturnType<typeof ui.desktopInput>>);
    await ui.panel.submit("Scroll the list down.");
    expect(ui.requests[1].displayHistory?.[0].scrollPosition).toBeUndefined();
  });

  it("does not mistake a later scroll for proof of an unresponsive switch", async () => {
    const ui = fixture([click, { op: "scroll", x: 120, y: 80, dy: -400 },
      { op: "done", text: "I enabled the setting." }, { op: "ask", text: "Which profile?" }]);
    await ui.panel.submit("Enable automatic updates.");
    expect(ui.requests[3].feedback).toContain("Unverified");
    expect(ui.panel.state.phase).not.toBe("done");
  });

  it("keeps each receipt when the planner asks for help after three clicks", async () => {
    const ui = fixture([click, click, click, { op: "ask", text: "Please click the button." }]);
    await ui.panel.submit("Enable automatic updates.");
    expect(ui.inputs).toHaveLength(3);
    expect(ui.requests[3].displayHistory?.map(row => row.receipt)).toEqual([1, 2, 3]);
    expect(ui.requests[3]).not.toHaveProperty("recovery");
    expect(ui.panel.state.phase).toBe("waiting");
    expect(ui.panel.state.reply?.text).toBe("Please click the button.");
  });

  it("accepts the first eligible picture and waits for a model request to observe again", async () => {
    const ui = fixture([click, () => {
      ui.repaint("delayed");
      return { op: "observe" };
    }, { op: "done", basis: ["click"], text: "I clicked the button." }]);
    await ui.panel.submit("Click the fixture button.");
    expect(ui.inputs).toHaveLength(1);
    expect(ui.requests.map(r => r.desktop?.layout.revision)).toEqual([1, 3, 4]);
    expect(ui.requests[1].desktop?.image).toBe(ui.requests[0].desktop?.image);
    expect(ui.requests[2].desktop?.image).not.toBe(ui.requests[1].desktop?.image);
    expect(ui.requests[2].displayReceipts).toEqual({ click: 1 });
    expect(ui.panel.state.phase).toBe("done");
  });

  const launcherItems = [{ name: "Acme", x: 222, y: 277 }];
  const icon = { op: "click", x: 222, y: 277 } as const;
  it("exposes optional observed centres but keeps the ordinary pixel command and receiver checks", async () => {
    const ui = fixture([icon, { op: "done", basis: ["click"], text: "Acme is open." }], {
      launcherItems, launcherKind: "application", reviewLabel: "Acme",
    });
    await ui.panel.submit("Open the chat app.");
    expect(JSON.stringify(ui.wireMessages[0])).toContain("Acme");
    expect(ui.inputs).toMatchObject([{ x: 444, y: 554, action: "click" }]);
    expect(ui.panel.state.phase).toBe("done");
    ui.expectDisplayOnly();
  });

  it("reports a native toggle reading with the first fresh picture without polling for animation", async () => {
    const ui = fixture([click, { op: "done", basis: ["click"], text: "Auto-save is enabled." }]);
    const toggle = { before: false, after: true };
    ui.desktopInput.mockResolvedValueOnce({ ok: true, dispatch: "sent", afterMs: 201, toggle } as
      Awaited<ReturnType<typeof ui.desktopInput>>);
    await ui.panel.submit("Enable auto-save.");
    expect(ui.desktopInput).toHaveBeenCalledOnce();
    expect(ui.requests).toHaveLength(2);
    expect(ui.requests[1].desktop?.layout.captureTime).toBe(300);
    expect(ui.requests[1].displayHistory?.[0]).toMatchObject({ toggle, result: "sent" });
    expect(JSON.stringify(ui.wireMessages[1])).toContain('toggle');
    expect(ui.panel.state.phase).toBe("done");
  });

  it("returns only confirmed before and after values for a switch, independent of local animation", async () => {
    for (const after of [true, false]) {
      const ui = fixture([click, { op: "done", basis: after ? ["click"] : undefined, text: "Auto-save is enabled." },
        { op: "ask", text: "Which profile should I use?" }]);
      const toggle = { before: false, after };
      ui.desktopInput.mockResolvedValueOnce({ ok: true, dispatch: "sent", afterMs: 101, toggle } as
        Awaited<ReturnType<typeof ui.desktopInput>>);
      await ui.panel.submit("Enable auto-save.");
      expect(ui.requests[1].displayHistory?.[0].toggle).toEqual(toggle);
      expect(ui.requests[1].feedback).toContain(after ? "now on" : "now off");
      expect(ui.panel.state.phase === "done").toBe(after);
    }
  });

  it("uses a control-name error for repeated title mismatches without falling back to the Dock", async () => {
    const ui = fixture([...Array.from({ length: 4 }, (_, i) => ({ ...click, x: 125 + i, expectedTitle: "Quarterly plan" })),
      { op: "ask", text: "Which project name?" }]);
    ui.desktopTarget.mockResolvedValue({ ok: false, reason: "point_title_mismatch" });
    await ui.panel.submit("Select Quarterly plan.");
    expect(ui.inputs).toHaveLength(0);
    expect(ui.panel.state.phase).toBe("waiting");
    expect(ui.requests[4].displayHistory?.every(h => h.reason === "point_title_mismatch")).toBe(true);
    expect(ui.panel.state.reply?.text).toContain("name");
    expect(ui.panel.state.reply?.text).not.toContain("Dock");
  });

  it("does not dispatch a title mismatch and uses a new detailed frame to find the exact item", async () => {
    const expectedTitle = "Plan";
    const ui = fixture([{ ...click, expectedTitle }, { ...click, x: 160, y: 75, expectedTitle },
      { op: "done", basis: ["click"], text: "Plan is selected." }]);
    ui.desktopTarget.mockResolvedValueOnce({ ok: false, reason: "point_title_mismatch" });
    await ui.panel.submit("Select Plan.");
    expect(ui.inputs).toHaveLength(1);
    expect(ui.inputs[0]).toMatchObject({ action: "click", expectedTitle });
    expect(ui.requests[1].feedback).toContain("did not match");
    expect(ui.requests[1].desktop?.inspection).toBe(true);
    expect(ui.requests[1].displayHistory?.[0]).toMatchObject({ result: "not_sent", reason: "point_title_mismatch" });
    expect(ui.panel.state.phase).toBe("done");
    ui.expectDisplayOnly();
  });

  it("keeps the actual launch failure during dialogue and reports it on request without another action", async () => {
    const ui = fixture([{ op: "open_app", name: "Example" }], { unconfirmedLaunch: true });
    ui.panel.listening(true);
    await ui.panel.submit("Open Example.");
    const outcome = ui.panel.state.caption;
    expect(ui.panel.state.phase).toBe("error");
    ui.panel.voiceReply("I can hear you.");
    expect(ui.panel.state).toMatchObject({ phase: "error", caption: outcome, reply: { text: "I can hear you." } });
    expect(ui.panel.voiceStatus()).toBe(outcome);
    expect(ui.panel.state.reply?.text).toBe(outcome);
    expect(ui.inputs).toHaveLength(1);
    expect(ui.panel.state.listening).toBe(true);
  });

  it.each(["done", "ask"] as const)("keeps a %s response off the launcher across interrupted speech and read-back", async op => {
    const text = op === "done" ? "The draft is on screen." : "Which draft?";
    const ui = fixture([op === "done" ? { op, text, basis: ["view"] } : { op, text }]);
    ui.panel.listening(true);
    await ui.panel.submit("Check the draft", true);
    expect(ui.panel.state).toMatchObject({ phase: op === "done" ? "done" : "waiting", caption: "", reply: { text } });
    ui.panel.partial("new");
    expect(ui.panel.state.reply).toBeUndefined();
    ui.panel.partial("");
    expect(ui.panel.state).toMatchObject({ listening: true, partial: "", caption: "" });
    expect(ui.panel.voiceReply("I can hear you.")).toBe("shown");
    expect(ui.panel.taskReceipt).toBe(text);
    expect(ui.panel.state.reply?.text).toBe("I can hear you.");
    expect(ui.panel.voiceStatus()).toBe(text);
    expect(ui.panel.state.reply?.text).toBe(text);
    ui.panel.partial("another");
    ui.panel.listening(false);
    expect(ui.panel.state).toMatchObject({ listening: false, caption: "", partial: "" });
    expect(ui.states.some(s => s.caption === text || s.caption === "I can hear you.")).toBe(false);
    expect(ui.inputs).toHaveLength(0);
  });

  it("keeps the last real result across repeated voice turns, but clears it on stop", async () => {
    const ui = fixture([click, { op: "done", basis: ["click"], text: "Plan is selected." }]);
    ui.panel.listening(true);
    await ui.panel.submit("Select Plan.");
    expect(ui.panel.voiceStatus()).toBe("Plan is selected.");
    ui.panel.voiceReply("我打开的是另一个吗？");
    expect(ui.panel.state.reply?.text).toBe("我打开的是另一个吗？");
    expect(ui.panel.state.phase).not.toBe("done");
    const turn = ui.panel.state.reply?.voiceTurn;
    ui.panel.voiceReply("我打开的是另一个吗？");
    expect(ui.panel.state.reply?.voiceTurn).not.toBe(turn);
    expect(ui.panel.voiceStatus()).toBe("Plan is selected.");
    expect(ui.inputs).toHaveLength(1);
    ui.panel.stop();
    ui.panel.listening(true);
    expect(ui.panel.voiceStatus()).not.toBe("Plan is selected.");
    expect(ui.panel.state.caption).toBe("");
    expect(ui.panel.state.reply?.text).toContain("no confirmed task result");
    expect(ui.panel.taskReceipt).toBeUndefined();
  });

  it.each(["changed pixels", "moved control", "unrelated repaint", "takeover"] as const)(
    "rechecks the referenced control before a single delivery on %s", async change => {
      const options: Options = { controlHints: [["button", 76, 54, 80, 30]], currentDesktopInput: () => true };
      const moved = change === "moved control" || change === "changed pixels";
      const finished = { op: "done", basis: ["click"], text: "Chosen." } as const;
      const ui = fixture([request => {
        const messages = ui.wireMessages[0] as { content: { text: string }[] }[];
        const at: string = JSON.parse(messages[1].content[0].text).controlHints[0][5];
        if (change === "moved control") options.controlHints = [["button", 140, 54, 80, 30]];
        if (change === "takeover") ui.userInput();
        if (change === "changed pixels" || change === "unrelated repaint") ui.repaint("Different layout");
        if (change === "unrelated repaint") request.desktop!.unchanged = vi.fn(() => true);
        return { op: "click" as const, at };
      }, ...(moved ? [{ op: "click" as const, x: 140, y: 54 }] : []),
      change === "takeover" ? { op: "ask", text: "Continue?" } : { ...finished, basis: ["click"] }], options);
      await ui.panel.submit("Select the control.");
      if (change === "takeover") {
        expect(ui.inputs).toHaveLength(0);
        expect(ui.requests[1].displayHistory?.[0]?.reason).toBe("user_input_changed");
        return;
      }
      expect(ui.inputs.map(i => i.x)).toEqual([moved ? 280 : 152]);
      if (moved) {
        expect(ui.requests[1].displayHistory?.[0]).toMatchObject({ result: "not_sent", reason: "observation_changed" });
        expect(ui.requests[1].displayReceipts).toEqual({});
        expect(ui.requests[1].freshVisual).toBe(true);
        const packet = ui.wireMessages[1] as { content: { text: string }[] }[];
        expect(JSON.parse(packet[1].content[0].text).previous[0].command).toEqual({ op: "click" });
      }
      expect(ui.panel.state.phase).toBe("done");
    });

  it("keeps a current coordinate on an animated receiver with no accessibility label", async () => {
    const currentDesktopInput = vi.fn(() => true);
    const ui = fixture([request => {
      ui.repaint("New animation frame");
      request.desktop!.unchanged = () => false;
      return icon;
    }, { op: "done", basis: ["click"], text: "Clicked." }], { launcherItems, currentDesktopInput });
    await ui.panel.submit("Click the selected position");
    expect(ui.inputs.map(action => action.action)).toEqual(["click"]);
    expect(ui.desktopTarget).toHaveBeenCalledOnce();
    expect(ui.next).toHaveBeenCalledTimes(2);
    expect(currentDesktopInput.mock.calls).toEqual([[8], [8]]);
    expect(ui.panel.state.phase).toBe("done");
  });

  it("rechecks the physical input revision at dispatch without recapturing a non-pointer-relative action", async () => {
    const currentDesktopInput = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    const ui = fixture([click, { op: "ask", text: "Resume?" }], { currentDesktopInput });
    await ui.panel.submit("Click here");
    expect(ui.desktopTarget).toHaveBeenCalledOnce();
    expect(ui.desktopInput).not.toHaveBeenCalled();
    expect(ui.requests[1].displayHistory?.[0]?.result).toBe("not_sent");
  });

  it.each(["folder", "item", "application"] as const)(
    "delivers an exact Dock centre even when the observed label or role disagrees, %s", async launcherKind => {
      const ui = fixture([icon, { op: "done", basis: ["click"], text: "Clicked." }],
        { launcherItems, launcherKind, reviewLabel: "Different" });
      await ui.panel.submit("Click that position.");
      expect(ui.inputs).toMatchObject([{ action: "click", x: 444, y: 554 }]);
      expect(ui.requests[1].displayHistory?.[0]).toMatchObject({ result: "sent", hit: launcherKind, targetLabel: "Different" });
    });

  it.each(["folder", "application"] as const)("accepts bare pixels on a %s and reports the actual hit", async launcherKind => {
    const ui = fixture([click, { op: "done", text: "Opened." }], { launcherKind, launcherItems });
    await ui.panel.submit("Click the item in the Dock.");
    expect(ui.inputs).toMatchObject([{ x: 200, y: 100 }]);
    expect(ui.requests[1].displayHistory?.[0]).toMatchObject({ hit: launcherKind });
  });

  it("does not accept a settings success claim after just launching an app", async () => {
    const ui = fixture([icon, { op: "done", text: "I enabled notifications." },
      { op: "ask", text: "Which account?" }], {
      launcherItems, launcherKind: "application", reviewLabel: "Acme",
    });
    await ui.panel.submit("Enable notifications in Acme.");
    expect(ui.inputs).toHaveLength(1);
    expect(ui.requests[2].feedback).toContain("Unverified");
  });

  it("passes through an older helper’s self_input receipt without inventing a new access rule", async () => {
    const ui = fixture([click, icon, { op: "done", basis: ["click"], text: "Acme is open." }], {
      launcherItems, launcherKind: "application", reviewLabel: "Acme",
    });
    ui.desktopTarget.mockResolvedValueOnce({ ok: false, reason: "self_input" });
    await ui.panel.submit("Open Acme.");
    expect(ui.requests[1].displayHistory?.[0]).toMatchObject({ result: "not_sent", reason: "self_input" });
    expect(ui.requests[1].freshVisual).toBe(true);
    expect(ui.requests[1].feedback).toContain("self_input");
    expect(ui.lookups).not.toContain(true);
    expect(ui.inputs).toMatchObject([{ x: 444, y: 554, action: "click" }]);
    expect(ui.panel.state.phase).toBe("done");
    ui.expectDisplayOnly();
  });

  it("stops a repeated self-hit without posting an input or claiming success", async () => {
    const ui = fixture([click, click, click, { op: "done", basis: ["click"], text: "Opened." },
      { op: "ask", text: "Which window?" }]);
    ui.desktopTarget.mockResolvedValue({ ok: false, reason: "self_input" });
    await ui.panel.submit("Open Acme.");
    expect(ui.requests).toHaveLength(5);
    expect(ui.inputs).toHaveLength(0);
    expect(ui.requests.at(-1)?.feedback).toContain("missing_receipt");
    expect(ui.panel.state.reply?.text).toBe("Which window?");
  });

  it("preserves user input changes without losing the session or the current scale", async () => {
    const ui = fixture([click, { op: "ask", text: "Which button?" }]);
    ui.desktopTarget.mockResolvedValueOnce({ ok: false, reason: "user_input_changed" });
    await ui.panel.submit("Click the gray fixture button.");
    expect(ui.requests[1].displayHistory?.[0]).toMatchObject({ result: "not_sent", reason: "user_input_changed" });
    expect(ui.requests[1].feedback).toContain("user interacted");
    expect(ui.requests[1].freshVisual).toBeUndefined();
    expect(ui.lookups).not.toContain(true);
    expect(ui.inputs).toHaveLength(0);
  });

  it.each([{ op: "key", key: "left" }, { op: "type", text: "North" }] as const)(
    "refreshes the actual receiver once before the first $op when the panel yielded focus", async action => {
      const ui = fixture([action, { op: "ask", text: "Next?" }],
        { beforeInput: () => "released", currentDesktopInput: revision => revision === 8 });
      await ui.panel.submit("Work in the current document");
      expect(ui.desktopTarget).toHaveBeenCalledOnce();
      expect(ui.inputs).toMatchObject([{ action: action.op, inputRevision: 8, panelRevision: 1, revision: 2 }]);
      expect(ui.next.mock.calls[1]?.slice(2)).toEqual([undefined, false, undefined, 100]);
    });

  it("avoids a verified editor on authorized input only, keeping display failures outside execution", async () => {
    const avoidEditor = vi.fn(() => { throw Error("overlay closed"); });
    const ui = fixture([{ op: "type", text: "North" }, { op: "ask", text: "Next?" }], {
      editorBounds: [20, 60, 220, 120], avoidEditor,
    });
    await ui.panel.submit("Write this");
    expect(avoidEditor).toHaveBeenCalledWith([20, 60, 220, 120]);
    expect(ui.inputs).toMatchObject([{ action: "type", text: "North" }]);
    expect(JSON.stringify(ui.wireMessages)).not.toContain("editorBounds");
  });

  it("rejects an actual physical input during panel release before lookup", async () => {
    const ui = fixture([{ op: "type", text: "North" }, { op: "ask", text: "Next?" }], {
      beforeInput() { ui.userInput(); return "released"; },
    });
    await ui.panel.submit("Write this");
    expect(ui.inputs).toHaveLength(0);
    expect(ui.desktopTarget).not.toHaveBeenCalled();
    expect(ui.requests[1].displayHistory?.[0]).toMatchObject({ result: "not_sent", reason: "user_input_changed" });
  });

  it("does not send keys into a launcher that failed to relinquish focus", async () => {
    const avoidEditor = vi.fn();
    const ui = fixture([{ op: "key", key: "enter" }, { op: "ask", text: "Next?" }],
      { beforeInput: () => "retained", editorBounds: [20, 60, 220, 120], avoidEditor });
    await ui.panel.submit("Use the focused item");
    expect(avoidEditor).not.toHaveBeenCalled();
    expect(ui.desktopTarget).not.toHaveBeenCalled();
    expect(ui.inputs).toHaveLength(0);
  });

  it.each(["keyboard_target_changed", "keyboard_target_unavailable", "keyboard_display_mismatch", "shortcut_unavailable"])(
    "reports a confirmed miss (%s) to the native operator and only executes a new proposal", async reason => {
      const receipt = vi.fn(async () => true);
      const ui = fixture([{ op: "hotkey", name: "spotlight" }, click, { op: "ask", text: "Next?" }], {
        nativeSession: { valid: () => true, receipt }, beforeInput: () => "released",
      });
      ui.desktopTarget.mockResolvedValueOnce({ ok: false, reason });
      await ui.panel.submit("Open an application");
      expect(receipt.mock.calls).toEqual([[expect.objectContaining({ op: "hotkey" }), false, reason],
        [expect.objectContaining({ op: "click" }), true]]);
      expect(ui.inputs.map(i => i.action)).toEqual(["click"]);
      expect(ui.desktopTarget).toHaveBeenCalledTimes(2);
    });

  it.each(["user_input_changed", "accessibility_denied", "screen_recording_denied", "desktop_picture_changed"])(
    "does not offer an automatic continuation on %s", async reason => {
      const receipt = vi.fn(async () => true);
      const ui = fixture([{ op: "hotkey", name: "spotlight" }, click], { nativeSession: { valid: () => true, receipt } });
      ui.desktopTarget.mockResolvedValueOnce({ ok: false, reason });
      await ui.panel.submit("Open an application");
      expect(receipt).not.toHaveBeenCalled();
      expect(ui.requests).toHaveLength(1);
      expect(ui.inputs).toHaveLength(0);
    });

  it("maps a permitted symbolic macOS hotkey to the keyboard path without inventing a key code", async () => {
    const ui = fixture([{ type: "computer.hotkey", name: "spotlight" }, {op: "done", basis: ["hotkey"], text: "Spotlight is open."}]);
    await ui.panel.submit("Open Spotlight.");
    expect(ui.inputs).toMatchObject([{ action: "hotkey", key: "spotlight", inputRevision: 8 }]);
    expect(ui.inputs[0]).not.toHaveProperty("x");
    expect(JSON.stringify(ui.wireMessages[0])).toContain("computer.hotkey");
    ui.expectDisplayOnly();
  });

  it.each(["cmd+space", "Ctrl+Left", "control+right", "spotlight"] as const)(
    "keeps keyboard commands available without injecting a system shortcut preference, %s", async key => {
      const ui = fixture([key === "spotlight" ? { type: "computer.hotkey", name: key } : { op: "key", key },
        { op: "done", basis: ["view"], text: "Observed." }]);
      await ui.panel.submit("Use this key.");
      expect(JSON.stringify(ui.wireMessages)).not.toContain("prefers to avoid macOS system shortcuts");
      expect(ui.inputs).toMatchObject([{ action: key === "spotlight" ? "hotkey" : "key", key }]);
      expect(ui.requests[1].displayHistory?.at(-1)?.result).toBe("sent");
    });

  it("sends updated custom instructions with the task without cancelling or repeating the current input", async () => {
    const options = { instructions: "Short answers" };
    const ui = fixture([{ type: "computer.hotkey", name: "spotlight" }, { op: "ask", text: "Next?" }], options);
    ui.desktopTarget.mockImplementationOnce(async () => { options.instructions = "Keep formatting"; return receiver; });
    await ui.panel.submit("Open Spotlight.");
    expect(ui.desktopTarget).toHaveBeenCalledOnce();
    expect(ui.inputs).toHaveLength(1);
    for (const [index, preferences] of ["Short answers", "Keep formatting"].entries()) {
      const [system, user] = ui.wireMessages[index] as [{ content: string }, { content: { text: string }[] }];
      expect(system.content).not.toContain(preferences);
      expect(JSON.parse(user.content[0].text)).toMatchObject({ preferences, request: "Open Spotlight." });
    }
  });

  it("uses the whole image for coordinates and requests detail when nothing received the proposed input", async () => {
    const ui = fixture([click, { op: "ask", text: "Which control?" }]);
    ui.desktopTarget.mockResolvedValueOnce(undefined);
    await ui.panel.submit("Click the gray fixture button.");
    expect(ui.inputs).toHaveLength(0);
    expect(ui.requests[1].displayHistory?.[0]).toMatchObject({result:"not_sent", reason:"target_unavailable"});
    expect(ui.requests[1].freshVisual).toBe(true);
    expect(ui.requests[1].desktop?.inspection).toBe(true);
    expect(ui.requests[1].feedback).toContain("No input delivered");
    expect(JSON.stringify(ui.wireMessages[0])).toContain("ENTIRE 488 by 300 image");
    expect(JSON.stringify(ui.wireMessages[0])).not.toContain("imageRect");
  });

  it.each(["unique", "overlap", "editor", "outside"] as const)(
    "shares only unambiguous pre-input control words with the reviewer (%s)", async kind => {
      const hints: NonNullable<DesktopObservation["controlHints"]> = [
        [kind === "editor" ? "editor" : "button", kind === "outside" ? 210 : 100, 50, 100, 40],
        ...(kind === "overlap" ? [["button", 104, 52, 80, 40] as const] : []),
      ];
      let read = 0;
      const ui = fixture([
        { ...click, verify: true },
        { op: "assess", remaining: [], basis: ["click"], text: "Sent." },
      ], {
        controlHints: hints, reviewDisplayResult: true,
        readVisible: async () => [{ text: ++read === 1 ? "Before" : "After", box: [0.2, 0.14, 0.1, 0.05] }],
      });
      await ui.panel.submit("Click once.");
      const packet = ui.wireMessages[1] as { content: { text: string }[] }[];
      const [event] = JSON.parse(packet[1].content[0].text).thisTurn.delivered;
      expect(event.visibleBefore).toEqual(kind === "unique" ? ["Before"] : undefined);
      expect(event.targetLabel).toBeUndefined();
      expect(ui.inputs).toHaveLength(1);
    });

  it("separates the posted point from a later pointer sample when no receiver name is available", async () => {
    const ui = fixture([
      { ...click, verify: true },
      { op: "assess", remaining: [], basis: ["click"], text: "The click was sent." },
    ], { cursorPosition: [400, 300], reviewDisplayResult: true });
    await ui.panel.submit("Click once.");
    expect(ui.inputs).toHaveLength(1);
    expect(ui.requests[1].displayReview?.proposal.op).toBe("verify");
    const packet = ui.wireMessages[1] as { content: { text: string }[] }[];
    const body = JSON.parse(packet[1].content[0].text);
    expect(body.thisTurn.delivered).toMatchObject([{
      op: "click", receipt: 1, after: 2,
      position: { display: 1, leftPercent: 20, topPercent: 17 },
      pointerAfter: { display: 1, leftPercent: 41, topPercent: 50 },
    }]);
    expect(body.thisTurn.delivered[0]).not.toHaveProperty("targetLabel");
    expect(body.thisTurn.delivered[0]).not.toHaveProperty("effect");
  });

  it.each([false, true])("passes the receipt and first fresh picture without judging the click (repaint=%s)", async repaint => {
    const ui = fixture([click, click, { op: "done", basis: ["click"], text: "Clicked twice." }],
      { currentDesktopInput: () => true });
    const deliver = ui.desktopInput.getMockImplementation()!;
    ui.desktopInput.mockImplementation(async input => {
      const result = await deliver(input);
      if (repaint) ui.repaint("frame " + ui.inputs.length);
      return result;
    });
    await ui.panel.submit("Click the same spot twice, checking the screen each time.");
    expect(ui.inputs.map(input => input.action)).toEqual(["click", "click"]);
    expect(ui.requests).toHaveLength(3);
    for (const i of [1, 2]) {
      const packet = ui.wireMessages[i] as { content: { text: string; image_url?: { url: string } }[] }[];
      const message = JSON.parse(packet[1].content[0].text);
      expect(message.previous.at(-1)).toMatchObject({ result: "sent", receipt: i, command: { op: "click" } });
      expect(message.thisTurn.delivered.at(-1)).toMatchObject({
        receipt: i, position: { display: 1, leftPercent: 20, topPercent: 17 },
      });
      expect(message.thisTurn.delivered.at(-1)).not.toHaveProperty("pointerAfter");
      expect(message.previous.at(-1)).not.toHaveProperty("effect");
      expect(message).not.toHaveProperty("recovery");
      expect(message).not.toHaveProperty("surfaceChanges");
      expect(message.feedback).not.toMatch(/pixels changed|no clear|away from|could not be compared/i);
      const pictures = packet[1].content.flatMap(part => part.image_url?.url ?? []);
      expect(pictures).toEqual([ui.requests[i].desktop!.image]);
      expect(pictures[0] !== ui.requests[i - 1].desktop!.image).toBe(repaint);
      expect(ui.requests[i].desktop!.layout.revision).toBe(i + 1);
    }
  });

  it("allows a new proposal on unchanged pixels after waiting", async () => {
    const ui = fixture([click, { op: "wait", ms: 1 }, click, { op: "ask", text: "Which control?" }]);
    await ui.panel.submit("Click the gray fixture button.");
    expect(ui.inputs).toHaveLength(2);
    expect(ui.requests.at(-1)?.displayHistory?.at(-1)).toMatchObject({ result: "sent", receipt: 2 });
  });

  it("resolves coordinates on the latest picture even if their numbers appeared on another size", async () => {
    const ui = fixture([click, { type: "computer.inspect" }, click, { op: "ask", text: "Which button?" }], { inspectionScale: 2 });
    await ui.panel.submit("Click the gray fixture button.");
    expect(ui.inputs.map(input => input.x)).toEqual([200, 100]);
    expect(ui.desktopTarget).toHaveBeenCalledTimes(2);
    expect(ui.requests[3].displayHistory?.at(-1)).toMatchObject({ result: "sent", receipt: 2 });
    const data = (ui.wireMessages[2] as {content: {text: string}[]}[])[1].content[0].text;
    expect(JSON.parse(data).previous[0].command).toEqual({ op: "click" });
  });

  it("does not reject new coordinates or reuse earlier grid restrictions on another display", async () => {
    const ui = fixture([click, { type: "computer.inspect" }, { ...click, x: 310, y: 242 },
      { op: "peek", displayID: 2 }, click, { op: "ask", text: "Which tab?" }], { inspectionScale: 2 });
    await ui.panel.submit("Click the gray buttons on both displays.");
    expect(ui.inputs.map(i => i.displayID)).toEqual([1, 1, 2]);
  });

  it("does not infer the state of a switch from a preceding click", async () => {
    const ui = fixture([click, { ...click, x: 200 }, { op: "observe" },
      { op: "done", text: "I enabled the setting." }, { op: "ask", text: "Which account?" }]);
    await ui.panel.submit("Open settings and enable automatic updates.");
    expect(ui.inputs).toHaveLength(2);
    expect(ui.requests[4].feedback).toContain("Unverified");
    expect(ui.panel.state.phase).not.toBe("done");
  });

  it("delivers a new proposal at the same physical location on a higher resolution observation", async () => {
    const ui = fixture([
      click,
      { type: "computer.inspect" },
      { ...click, x: 200, y: 100 },
      { op: "ask", text: "Which control?" },
    ], { inspectionScale: 2 });
    await ui.panel.submit("Click the gray fixture button.");
    expect(ui.requests[2].desktop?.layout.displays[0].imageRect).toEqual([0, 0, 800, 600]);
    expect(ui.inputs.map(input => [input.x, input.y])).toEqual([[200, 100], [200, 100]]);
    expect(ui.requests[3].displayHistory?.at(-1)).toMatchObject({ result: "sent", receipt: 2 });
  });

  it.each([1, 2, 3])("records each proposal with its own click count %i across inspection", async count => {
    const sent = { ...click, count };
    const ui = fixture([sent, { op: "inspect" }, { ...sent, x: 200, y: 100 }, { op: "ask", text: "Which field?" }],
      { inspectionScale: 2 });
    await ui.panel.submit("Click this control.");
    expect(ui.inputs.map(i => i.count)).toEqual([count, count]);
    expect(ui.requests[3].displayHistory?.map(r => r.receipt)).toEqual([1, undefined, 2]);
    expect(ui.panel.state.phase).toBe("waiting");
    ui.expectDisplayOnly();
  });

  it("starts a separate receipt when an input reaches another position", async () => {
    const other = { ...click, x: 340, y: 160 };
    const ui = fixture([click, click, other, other, { op: "ask", text: "Which one?" }],
      { inspectionScale: 2 });
    await ui.panel.submit("Click both controls.");
    expect(ui.inputs.map(i => i.x)).toEqual([200, 200, 680, 680]);
    expect(ui.requests[4].displayHistory?.map(r => r.receipt)).toEqual([1, 2, 3, 4]);
    expect(ui.panel.state.phase).toBe("waiting");
  });

  it("does not infer a repeat from nearby coordinates and unchanged pixels", async () => {
    const check = { ...click, x: 191, y: 99 };
    const ui = fixture([click, { op: "inspect" }, check, { op: "observe" }, check,
      { op: "ask", text: "The switch did not change." }],
      { inspectionScale: 2 });
    await ui.panel.submit("Turn on automatic updates.");
    expect(ui.inputs.map(i => i.x)).toEqual([200, 191, 191]);
    expect(ui.desktopTarget).toHaveBeenCalledTimes(3);
    expect(ui.requests[3].displayHistory?.at(-1)).toMatchObject({ result: "sent", receipt: 2 });
    expect(ui.requests[5].displayHistory?.at(-1)).toMatchObject({ result: "sent", receipt: 3 });
    expect(ui.panel.state.phase).not.toBe("done");
  });

  it.each([191, 165])(
    "allows a distinct target after an inspection at x=%d", async x => {
      const ui = fixture([click, { op: "inspect" }, { ...click, x, y: 99 }, { op: "ask", text: "Which account?" }],
        { inspectionScale: 2 });
      await ui.panel.submit("Click the two gray buttons.");
      expect(ui.inputs).toHaveLength(2);
    });

  it("lets the model recover after repeated refusals without a client attempt budget", async () => {
    const ui = fixture([click, { op: "observe" }, click, click, click, { ...click, x: 147 },
      { op: "done", basis: ["click"], text: "Clicked." }]);
    for (let i = 0; i < 4; i++) ui.desktopTarget.mockResolvedValueOnce({ ok: false, reason: "receiver_busy" });
    await ui.panel.submit("Click the gray fixture button.");
    expect(ui.requests).toHaveLength(7);
    expect(ui.inputs).toMatchObject([{ x: 294, action: "click" }]);
    expect(ui.requests.at(-1)?.displayReceipts).toEqual({ click: 1 });
    expect(ui.panel.state.phase).toBe("done");
  });

  it("does not use a previous settings click to report an undelivered second action as completed", async () => {
    const ui = fixture([click, { ...click, x: 210 }, { op: "done", text: "I enabled automatic updates." },
      { op: "ask", text: "Which account?" }]);
    ui.desktopTarget.mockResolvedValueOnce(receiver).mockResolvedValueOnce({ ok: false, reason: "receiver_busy" });
    await ui.panel.submit("Open settings and enable automatic updates.");
    expect(ui.inputs).toHaveLength(1);
    expect(ui.requests[3].feedback).toContain("Unverified");
    expect(ui.panel.state.phase).not.toBe("done");
  });

  const rejected = () => { throw new ModelError("invalid_request"); };
  it("recaptures after a rejected ninth proposal without replaying prior inputs", async () => {
    const looks: ModelReply[] = Array.from({ length: 7 }, () => ({op: "observe" as const}));
    const ui = fixture([click, ...looks, rejected, { op: "inspect" }, { op: "ask", text: "Which control?" }]);
    await ui.panel.submit("Click the gray fixture button.");
    expect(ui.inputs).toHaveLength(1);
    expect(ui.requests[9].freshVisual).toBe(true);
    expect(ui.requests[9].desktop!.layout.revision).toBeGreaterThan(ui.requests[8].desktop!.layout.revision);
    expect(ui.requests[9].displayHistory).toHaveLength(8);
    expect(ui.requests[9].displayHistory![0]).toMatchObject({ result: "sent", command: click });
    expect(ui.requests[10].desktop?.inspection).toBe(true);
    expect(ui.requests[10].displayHistory?.at(-1)?.command.op).toBe("inspect");
  });

  it.each(["question", "screen", "step", "completion"] as const)(
    "avoids a clarification loop without bypassing review of fresh evidence or success (%s)", async mode => {
      const ask = { op: "ask" as const, text: "Which workspace?" };
      const result = { op: "ask" as const, text: "Which destination?" };
      const done: DisplayCommand = { op: "done", basis: ["view"], text: "Draft claim" };
      const ui = fixture([click, { ...ask, text: "Earlier draft" },
        { op: "assess", remaining: ["Select a workspace"] },
        request => {
          if (mode === "screen") {
            ui.repaint("A new list");
            request.desktop!.image = "changed";
          }
          return mode === "completion" ? done : mode === "step" ? click : ask;
        },
        ...(mode === "step" ? [ask] : []), ...(mode === "question" ? [] : [result]),
      ], { reviewDisplayResult: true });
      await ui.panel.submit("Choose a workspace for the draft.");
      expect(ui.panel.state.phase).toBe("waiting");
      expect(ui.panel.state.reply?.text).toBe(mode === "question" ? ask.text : result.text);
      expect(ui.inputs.length).toBe(mode === "step" ? 2 : 1);
      expect(ui.requests.filter(r => r.displayReview)).toHaveLength(mode === "question" ? 1 : 2);
      expect(JSON.stringify(ui.wireMessages[2])).not.toContain("Earlier draft");
      if (mode === "screen" || mode === "step") {
        const wire = ui.wireMessages.at(-1) as { content: { text: string }[] }[];
        expect(JSON.parse(wire[1].content[0].text).earlierUnmet).toEqual(["Select a workspace"]);
      }
    });

  it("reviews the actual post-input evidence directly, and reopens unfinished work", async () => {
    const prepareReview = vi.fn();
    const ui = fixture([{ ...click, verify: true }, { op: "observe", note: "Still missing" },
      { op: "type", text: "One\nTwo", verify: true }, { op: "done", basis: ["click", "type"], text: "Visible" }],
      { reviewDisplayResult: true, prepareReview });
    await ui.panel.submit("Enter two lines in the editor");
    expect(prepareReview.mock.calls).toEqual([
      [ui.requests[1].submissionID, "observations"], [ui.requests[3].submissionID, "observations"],
    ]);
    expect(ui.requests.map(r => r.displayReview?.proposal.op)).toEqual([undefined, "verify", undefined, "verify"]);
    expect(ui.requests[1].freshVisual).toBe(true);
    expect(ui.requests[1].displayReceipts).toEqual({ click: 1 });
    expect(ui.requests[3].displayObservations?.delivered.at(-1)?.after).toEqual(expect.any(Number));
    expect(ui.requests[3].openRequirements).toEqual(["Still missing"]);
    const wire = ui.wireMessages[3] as { content: { text: string }[] }[];
    expect(JSON.parse(wire[1].content[0].text).earlierUnmet).toEqual(["Still missing"]);
    expect(ui.inputs.map(i => i.action)).toEqual(["click", "type"]);
    expect(ui.inputs[1].text).toBe("One\nTwo");
    expect(ui.panel.state.phase).toBe("done");
  });

  it("uses an already classified one-input goal to review the first matching receipt, never to act", async () => {
    const classify = vi.fn(async () => ({ kind: "direct" as const, recipient: "assistant" as const, singleInput: "click" as const }));
    const scopeReader = Object.assign(vi.fn(async () => undefined), { classify });
    const ui = fixture([click, { op: "done", basis: ["click"], text: "Selected" }],
      { scopeReader, reviewDisplayResult: true });
    await ui.panel.submit("Select the field.", true);
    expect(ui.requests.map(r => r.displayReview?.proposal.op)).toEqual([undefined, "verify"]);
    expect(ui.requests[1].displayReceipts).toEqual({ click: 1 });
    expect(ui.requests[1].displayObservations?.delivered[0].after).toEqual(expect.any(Number));
    expect(ui.inputs.map(i => i.action)).toEqual(["click"]);
    expect(ui.panel.state.phase).toBe("done");
    expect(classify).toHaveBeenCalledOnce();
    expect(scopeReader).not.toHaveBeenCalled();
  });
  it("leaves the remaining steps to the model after an inaccurate single-input prediction", async () => {
    const scopeReader = Object.assign(async () => undefined, {
      classify: async () => ({ kind: "direct" as const, recipient: "assistant" as const, singleInput: "click" as const }),
    });
    const ui = fixture([click, { op: "assess", remaining: ["The second setting is off."] }, click,
      { op: "done", basis: ["click"], text: "Both on" }, { op: "done", basis: ["click"], text: "Verified" }],
      { scopeReader, reviewDisplayResult: true });
    await ui.panel.submit("Turn on both settings.", true);
    expect(ui.requests.map(r => r.displayReview?.proposal.op)).toEqual([undefined, "verify", undefined, undefined, "done"]);
    expect(ui.requests[2].openRequirements).toEqual(["The second setting is off."]);
    expect(ui.inputs).toHaveLength(2);
    expect(ui.panel.state.phase).toBe("done");
  });
  it("never waits for a prediction or uses one for a different operation", async () => {
    const done = { op: "done", basis: ["click"], text: "Selected" } as const;
    for (const classify of [
      async () => ({ kind: "direct" as const, recipient: "assistant" as const, singleInput: "scroll" as const }),
      async () => new Promise<never>(() => {}),
    ]) {
      const scopeReader = Object.assign(async () => undefined, { classify });
      const ui = fixture([click, { ...done, basis: ["click"] }, { ...done, basis: ["click"] }],
        { scopeReader, reviewDisplayResult: true });
      await ui.panel.submit("Select the field.", true);
      expect(ui.requests.map(r => r.displayReview?.proposal.op)).toEqual([undefined, undefined, "done"]);
      expect(ui.inputs).toHaveLength(1);
    }
  });
  it("keeps a pending receipt visible after speech withdrawal and ignores late success for review", async () => {
    const prepareReview = vi.fn();
    const ui = fixture([{ ...click, verify: true }], { reviewDisplayResult: true, prepareReview });
    const voice = new AbortController();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    ui.desktopInput.mockImplementationOnce(async () => {
      await gate;
      return { ok: true, dispatch: "sent", afterMs: 201 };
    });
    ui.panel.listening(true);
    const run = ui.panel.submit("Select the field.", true, undefined, undefined, voice.signal);
    await vi.waitFor(() => expect(ui.desktopInput).toHaveBeenCalledOnce());
    voice.abort();
    ui.panel.stop();
    const stopped = ui.panel.state;
    release();
    await run;
    expect(stopped.caption).toContain("may have reached");
    expect(ui.panel.state).toMatchObject({ phase: "ready", caption: stopped.caption, canResume: false });
    expect(prepareReview).not.toHaveBeenCalled();
    expect(ui.requests).toHaveLength(1);
  });

  it("cannot trigger direct verification from a denied or uncertain action", async () => {
    const prepareReview = vi.fn();
    const ui = fixture([{ ...click, verify: true }], { reviewDisplayResult: true, uncertain: true, prepareReview });
    await ui.panel.submit("Click this");
    expect(prepareReview).not.toHaveBeenCalled();
    expect(ui.requests).toHaveLength(1);
    expect(ui.panel.state.phase).toBe("error");
  });

  it.each(["resume", "stop"])("backs off when throttled and can %s without replay", async action => {
    // The dispatcher uses node:timers/promises. Advance its actual
    // deadline rather than a mocked renderer clock.
    const attempts: number[] = [];
    const throttle = () => { attempts.push(performance.now()); throw new ModelError("throttled"); };
    const ui = fixture([click, throttle, throttle, { op: "done", text: "Clicked", basis: ["click"] }]);
    const running = ui.panel.submit("Click the gray fixture button.");
    await vi.waitFor(() => expect(ui.requests).toHaveLength(2));
    expect(ui.inputs).toHaveLength(1);
    if (action === "stop") ui.panel.stop();
    await running;
    expect(ui.inputs).toHaveLength(1);
    expect(ui.requests).toHaveLength(action === "stop" ? 2 : 4);
    if (action === "resume") {
      expect(attempts[1] - attempts[0]).toBeGreaterThanOrEqual(950);
      expect(performance.now() - attempts[1]).toBeGreaterThanOrEqual(1950);
      expect(ui.requests.at(-1)?.displayReceipts).toEqual({ click: 1 });
      expect(ui.requests[3].desktop!.layout.revision).toBeGreaterThan(ui.requests[1].desktop!.layout.revision);
      expect(ui.panel.state.phase).toBe("done");
    }
  }, 10_000);

  it("stops an open reconnect loop immediately without sending a stale decision", async () => {
    vi.useFakeTimers();
    try {
      const ui = fixture([rejected, rejected, click]);
      const running = ui.panel.submit("Click the gray fixture button.");
      await vi.advanceTimersByTimeAsync(50);
      expect(ui.requests).toHaveLength(2);
      ui.panel.stop();
      await vi.advanceTimersByTimeAsync(5000);
      await running;
      expect(ui.inputs).toHaveLength(0);
      expect(ui.requests).toHaveLength(2);
    } finally { vi.useRealTimers(); }
  });

  it.each(["connection", "timeout"] as const)("recovers only an unoffered display read (%s)", async reason => {
    const ui = fixture([click, { op: "type", text: "Written once" },
      () => { throw new InterruptedDisplayRead(reason); },
      { op: "done", text: "Checked", basis: ["click","type"] }]);
    await ui.panel.submit("Enter a line and check the result");
    expect(ui.inputs.map(i => i.action)).toEqual(["click", "type"]);
    expect(ui.requests[3]).toMatchObject({ freshVisual: true, displayReceipts: { click: 1, type: 1 } });
    expect(ui.requests[3].desktop!.layout.revision).toBeGreaterThan(ui.requests[2].desktop!.layout.revision);
    expect(ui.panel.state.phase).toBe("done");
  });
  it("recaptures on repeated explicit rejections but never retries an ambiguous disconnect", async () => {
    const ui = fixture([rejected, rejected, click, { op: "done", text: "Clicked", basis: ["click"] }]);
    await ui.panel.submit("Click the gray fixture button.");
    expect(ui.requests).toHaveLength(4);
    expect(ui.requests.slice(1,3).every(r => r.freshVisual)).toBe(true);
    expect(ui.inputs).toHaveLength(1);
    expect(ui.panel.state.phase).toBe("done");
    const disconnected = fixture([() => { throw new ModelError("connection"); }, click]);
    await disconnected.panel.submit("Click the gray fixture button.");
    expect(disconnected.requests).toHaveLength(1);
    expect(disconnected.inputs).toHaveLength(0);
  });

  it("binds the actual pointer to either end of a landmark gesture on a scaled screen", async () => {
    const { mapDisplayInput } = await import("../src/main/side-dive/display-command.js");
    const { resolveLandmarks } = await import("../src/main/side-dive/speech-landmarks.js");
    const { pointerPixels } = await import("../src/main/side-dive/desktop-picture.js");
    const cursorPosition: [number, number] = [200.75, 100.75];
    const ui = fixture([{ op: "done", basis: ["view"], text: "Seen" }], { cursorPosition });
    await ui.panel.submit("Observe");
    const view = ui.requests[0].desktop!;
    const at = pointerPixels(view);
    expect(at).toEqual({ x: 100, y: 50 });
    const resolve = (value: unknown) => {
      const cmd = resolveLandmarks([{ x: 290, y: 155 }], value, at);
      if (cmd?.op !== "click" && cmd?.op !== "drag" && cmd?.op !== "move") throw Error("Bad point");
      return mapDisplayInput(cmd, view);
    };
    for (const action of [{ op: "move", target: 0 }, { op: "click", target: 0 }, { op: "drag", source: 0, target: 1 }])
      expect(resolve(action)).toMatchObject({ input: { x: 200.75, y: 100.75 }, sampledPointer: cursorPosition });
    expect(resolve({ op: "drag", source: 1, target: 0 })).toMatchObject({
      input: { toX: 200.75, toY: 100.75 }, sampledPointer: cursorPosition,
    });
    expect(resolve({ op: "click", target: 1 })).not.toHaveProperty("sampledPointer");
  });

  it("keeps geometry evidence out of both cursor-click protocols and the native wheel command", async () => {
    const hints: DesktopObservation["controlHints"] = [["editor", 100, 50, 180, 26], ["button", 100, 50, 18, 18]];
    const ui = fixture([{ op: "click", at: "pointer" }, { type: "computer.click", button: "left" },
      { op: "done", basis: ["click"], text: "Clicked" }], { cursorPosition: [200.75, 100.75], controlHints: hints });
    await ui.panel.submit("Click here twice, observing each result.");
    expect(ui.inputs).toHaveLength(2);
    expect(ui.inputs.map(v => [v.x, v.y])).toEqual([[200.75, 100.75], [200.75, 100.75]]);
    expect(ui.inputs.every(v => !("inside" in v))).toBe(true);
    const { decodeDisplayCommand } = await import("../src/main/side-dive/display-command.js");
    const cursor = ui.requests[0].desktop;
    expect(decodeDisplayCommand('{"type":"computer.scroll","dx":0,"dy":-200}', cursor))
      .toEqual({ op: "scroll", x: 100, y: 50, dx: 0, dy: -200 });
    expect(() => decodeDisplayCommand('{"op":"click","at":"pointer","inside":[]}', cursor)).toThrow();
  });

  it("sends the same first voice protocol with unchanged evidence, permissions and correction handling", async () => {
    const ui = fixture([click, { op: "done", basis: ["click"], text: "Field selected." }]);
    await ui.panel.submit("Select the field.");
    const packet = (r: Request, corrected = false) =>
      displayMessages(r, "Current permission boundary", corrected, corrected ? "invalid command" : undefined);
    const first = { ...ui.requests[0], directReview: true, fromVoice: true, audioReading: "Select the field." };
    const opening = packet(first);
    const full = packet({ ...first, fromVoice: false });
    expect(opening[1]).toEqual(full[1]);
    const rules = String(opening[0].content);
    expect(rules).toEqual(full[0].content);
    for (const text of ["Current permission boundary", "superseded", "confirm", "verify", "pointer", "drag", "keyboardFocus"])
      expect(rules).toContain(text);
    expect(rules).toContain("computer.hotkey");
    expect(rules).not.toContain("prefers to avoid macOS system shortcuts");
    expect(rules).toContain('"verify":true');
    expect(rules).toContain('"verify":false');
    const live = displayMessages(first, "Current permission boundary", false, undefined, true);
    expect(live[0].content).toContain("intermediate actions");
    expect(live[0].content).not.toContain('"verify":false');
    expect(rules).not.toContain("already came forward");
    expect(packet(first, true)[0].content).toContain("invalid command");
    for (const r of [{ ...first, feedback: "No input sent" }, { ...first, taskGuidance: ["changed"] },
        { ...first, displayHistory: ui.requests[1].displayHistory }]) {
      expect(packet(r)[1]).not.toEqual(opening[1]);
    }
  });
  it("separates stateless decision phases using only delivered operations from this task", async () => {
    const ui = fixture([click, { op: "done", text: "Operator draft", basis: ["click"] },
      { op: "assess", remaining: [], text: "Checked", basis: ["view", "click"] },
      { op: "done", text: "Read-only draft", basis: ["view"] },
      { op: "assess", remaining: [], text: "Read-only", basis: ["view"] }], { reviewDisplayResult: true });
    await ui.panel.submit("Select the field");
    await ui.panel.submit("What is visible now?");
    function packet(request: Request, realtime = false) {
      const messages = displayMessages(request, "Boundary", false, undefined, realtime);
      const parts = messages[1].content as { text: string }[];
      return JSON.parse(parts[0].text);
    }
    expect(ui.requests.map(r => packet(r).decision)).toEqual([
      { phase: "before_input", basisOptions: ["view"] },
      { phase: "after_input", basisOptions: ["view", "click"] },
      { phase: "review", basisOptions: ["view", "click"] },
      { phase: "before_input", basisOptions: ["view"] },
      { phase: "review", basisOptions: ["view"] },
    ]);
    const rules = ui.requests.map(r => String(displayMessages(r, "Boundary", false)[0].content));
    expect(rules[0]).toContain("尚无操作回执");
    for (const operator of [rules[0], rules[1]]) {
      expect(operator).toContain('{"op":"done","basis":["view"],"text":');
      expect(operator).toContain('{"op":"ask","text":');
    }
    expect(rules[1]).not.toContain("尚无操作回执");
    expect(rules[1]).toContain("不要为了复核重做");
    expect(rules[2]).not.toContain("不要为了复核重做");
    expect(rules[2]).toContain("Independent read-only review");
    expect(packet({ ...ui.requests[1], displayReceipts: { click: 0 } }).decision)
      .toEqual({ phase: "before_input", basisOptions: ["view"] });
    expect(ui.requests.every(r => !packet(r, true).decision)).toBe(true);
    expect(JSON.stringify(packet(ui.requests[2]))).not.toContain("Operator draft");
    expect(ui.inputs.map(input => input.action)).toEqual(["click"]);
    expect(ui.panel.state.reply?.text).toBe("Read-only");
  });

  it("allows the native button command at the currently observed pointer without a preceding move", async () => {
    const cursor = { type: "computer.click", button: "left" } as const;
    const ui = fixture([cursor, { op: "move", x: 100, y: 50 }, cursor,
      { op: "done", basis: ["click"], text: "The button is active." }], { cursorPosition: [200, 100] });
    await ui.panel.submit("Click here. Then move and click again.");
    expect(ui.inputs.map(input => input.action)).toEqual(["click", "move", "click"]);
    expect(ui.inputs.at(-1)).toMatchObject({ x: 200, y: 100 });
    expect(ui.panel.state.phase).toBe("done");
  });

  it("binds a native button command to the new pointer observation, never the earlier move target", async () => {
    const ui = fixture([{ op: "move", x: 100, y: 50 }, { type: "computer.click", button: "left" },
      { op: "ask", text: "Which control?" }], { cursorPosition: [400, 320] });
    await ui.panel.submit("Move, then click at the observed pointer.");
    expect(ui.inputs.map(i => [i.action, i.x, i.y])).toEqual([["move", 200, 100], ["click", 400, 320]]);
  });

  it("rejects a native button command if the user took over during targeting", async () => {
    const ui = fixture([{ type: "computer.click", button: "left" }, { op: "ask", text: "Which control?" }],
      { cursorPosition: [200.2, 100.1], changeAfterHit: true });
    await ui.panel.submit("Click here.");
    expect(ui.inputs).toHaveLength(0);
    expect(ui.requests[1].displayHistory?.at(-1)?.result).toBe("not_sent");
  });

  it("accepts the original no-argument inspect and uses that scale again before delivering input", async () => {
    const ui = fixture([{type:"computer.inspect"}, click, {op:"peek",displayID:2}, {op:"ask",text:"Which row?"}]);
    await ui.panel.submit("Click the gray fixture button.");
    expect(ui.lookups).toEqual([false, true, true, true, false]);
    expect(ui.requests[1].desktop?.inspection).toBe(true);
    expect(ui.requests[1].displayHistory?.[0].command).toEqual({op:"inspect"});
    expect(ui.requests.at(-1)?.desktop?.inspection).toBe(false);
    expect(ui.inputs).toHaveLength(1);
  });

  it("lets the model request inspection on unchanged pixels and carries the first receipt into a scroll", async () => {
    const ui = fixture([click, { op: "inspect" }, {op:"scroll", x:220, y:220, dy:-300}, {op:"ask",text:"Which field?"}]);
    await ui.panel.submit("Click the fixture button and scroll the list.");
    expect(ui.inputs.map(row => row.action)).toEqual(["click","scroll"]);
    expect(ui.requests[2].desktop?.inspection).toBe(true);
    expect(ui.requests[2].displayHistory?.map(row => row.receipt)).toEqual([1, undefined]);
  });

  it("withholds input if the physical input revision changed after the native hit test", async () => {
    const ui = fixture([click, { op: "ask", text: "Did you want me to retry?" }], { changeAfterHit: true });
    await ui.panel.submit("Click the gray fixture button.");

    expect(ui.desktopTarget).toHaveBeenCalledOnce();
    expect(ui.desktopInput).not.toHaveBeenCalled();
    expect(ui.panel.state.phase).not.toBe("done");
    ui.expectDisplayOnly();
  });

  it.each([true, false])("keeps the review tied to the same control after a panel response (%s)", async approved => {
    const ui = fixture([{ ...click, confirm: "Apply these changes?" }, { op: "done", basis: ["click"],
      text: "The action was confirmed." }], { reviewLabel: "Arbitrary label" });
    const result = ui.panel.submit("Click the gray fixture button.");
    await vi.waitFor(() => expect(ui.panel.state.reviewId).toBeDefined());
    expect(ui.inputs).toHaveLength(0);
    ui.userInput();
    ui.panel.answerReview(ui.panel.state.reviewId!, approved);
    await result;
    expect(ui.desktopTarget).toHaveBeenCalledTimes(approved ? 2 : 1);
    expect(ui.inputs).toHaveLength(approved ? 1 : 0);
    if (approved) expect(ui.inputs[0].inputRevision).toBe(9);
    ui.expectDisplayOnly();
  });

  it("never replays an uncertain command", async () => {
    const ui = fixture([click, click, { op: "done", basis: ["click"], text: "I clicked the button." }], { uncertain: true });
    await ui.panel.submit("Click the gray fixture button.");

    expect(ui.desktopInput).toHaveBeenCalledOnce();
    expect(ui.states.some(state => state.phase === "done")).toBe(false);
    ui.expectDisplayOnly();
  });

  it("does not publish a success claim without any delivered input", async () => {
    const claim = "I clicked the button.";
    const ui = fixture([{ op: "done", text: claim }, { op: "done", text: claim }]);
    await ui.panel.submit("Click the gray fixture button.");

    expect(ui.desktopInput).not.toHaveBeenCalled();
    expect(ui.states.some(state => state.phase === "done" || state.caption === claim || state.reply?.text === claim)).toBe(false);
    ui.expectDisplayOnly();
  });

  it.each(["missing", "stale"] as const)("does not treat a native receipt as completion if the after-picture is %s", async afterPicture => {
    const claim = "I clicked the button.";
    const ui = fixture([click, { op: "done", text: claim }], { afterPicture });
    await ui.panel.submit("Click the gray fixture button.");

    expect(ui.desktopInput).toHaveBeenCalledOnce();
    expect(ui.requests).toHaveLength(1);
    expect(ui.states.some(state => state.phase === "done" || state.reply?.text === claim)).toBe(false);
    ui.expectDisplayOnly();
  });
});

describe("SideDive display command vocabulary", () => {
  it("lowers named wheel directions to native signed pixels and rejects ambiguous or invalid packets", async () => {
    const { decodeDisplayCommand } = await import("../src/main/side-dive/display-command.js");
    const decode = (values: object) => decodeDisplayCommand(JSON.stringify({ op: "scroll", x: 150, y: 85, ...values }));
    for (const [direction, dx, dy] of [["left", 420, 0], ["right", -420, 0], ["up", 0, 420], ["down", 0, -420]]) {
      expect(decode({ direction })).toEqual({ op: "scroll", x: 150, y: 85, dx, dy });
    }
    expect(decode({ direction: "left", pixels: 28 })).toMatchObject({ dx: 28, dy: 0 });
    expect(decode({ dx: 20, dy: -60 })).toMatchObject({ dx: 20, dy: -60 });
    for (const extra of [{ dy: 420 }, { dx: 0 }, { pixels: -4 }, { pixels: 0 }, { pixels: 2.5 },
      { pixels: 2147483648 }, { direction: "other" }, { x: -1 }, { fallback: true }])
      expect(() => decode({ direction: "down", ...extra })).toThrow();
  });

  it("resolves app-event axes, clicks and wheel packets on the current display only", async () => {
    const { decodeDisplayCommand, mapDisplayInput } = await import("../src/main/side-dive/display-command.js");
    const ui = fixture([{ op: "peek", displayID: 2 }, { op: "done", basis: ["view"], text: "The second display is visible." }]);
    await ui.panel.submit("What is on the second screen?");
    const read = ui.requests.at(-1)!.desktop!;
    const view: DesktopObservation = { ...read, layout: { ...read.layout, cursorDisplayID: 2, cursorPosition: [-600, -200] } };
    const decode = (packet: unknown) => decodeDisplayCommand(JSON.stringify(packet), view);
    expect(decode({ type: "computer.move", x: { relative: 20 }, y: { absolute: 270 } }))
      .toEqual({ op: "move", x: 120, y: 270 });
    expect(decode({ type: "computer.click", button: "left" })).toEqual({ op: "click", x: 100, y: 50, button: "left", cursor: "observed" });
    const scroll = decode({ type: "computer.scroll", dx: 70, dy: -380 });
    expect(scroll.op === "scroll" && mapDisplayInput(scroll, view)).toMatchObject({
      input: { action: "scroll", dx: 70, dy: -380, x: -600, y: -200, displayID: 2 },
    });
    expect(decode({ type: "computer.press", key: "cmd+f" })).toEqual({ op: "key", key: "cmd+f" });
    expect(decode({ type: "computer.text", text: "字符" })).toEqual({ op: "type", text: "字符" });
    expect(() => decode({ type: "computer.press", key: "enter", character: "a" })).toThrow();
    expect(() => decode({ type: "computer.click", button: "left", window: 12 })).toThrow();
    expect(() => decodeDisplayCommand('{"type":"computer.click","button":"left"}', read)).toThrow();
    ui.expectDisplayOnly();
  });

  it("maps only active display centres and keeps name-only click commands out of the protocol", async () => {
    const { launcherPixels } = await import("../src/main/side-dive/desktop-picture.js");
    const { decodeDisplayCommand } = await import("../src/main/side-dive/display-command.js");
    const ui = fixture([{ op: "peek", displayID: 2 }, { op: "done", basis: ["view"], text: "Second screen." }]);
    await ui.panel.submit("What is on the second screen?");
    const view = ui.requests.at(-1)!.desktop!;
    const items = launcherPixels(view.layout, [{name:"A",x:-600,y:-200},{name:"B",x:100,y:0}]);
    expect(items).toEqual([{name:"A",x:100,y:50}]);
    const raw = JSON.stringify({ op:"click", launcher:"A" });
    expect(() => decodeDisplayCommand(raw, {...view,launcherItems:items})).toThrow();
    expect(() => decodeDisplayCommand(raw, view)).toThrow();
  });

  it("draws on the large display without treating a mark as input", async () => {
    const { displayMark } = await import("../src/main/side-dive/display-command.js");
    const shape = { type: "computer.circle" as const, center: [100, 50] as [number, number], radius: 12 };
    const ui = fixture([{ op: "peek", displayID: 2 }, { op: "mark", shape }, { op: "done", basis: ["mark"], text: "Here." }]);
    await ui.panel.submit("Where is the search button?");
    expect(ui.panel.state.phase).toBe("done");
    expect(ui.inputs).toEqual([]);
    expect(displayMark(ui.requests.at(-1)!.desktop!, shape, "fast")?.rect).toEqual([-624, -224, 48, 48]);
    ui.expectDisplayOnly();
  });
});
describe("model-directed desktop turns", () => {
  it.each(["control", "editor", "other"] as const)("treats %s focus as evidence and dispatches the model's choice", async kind => {
    const ui = fixture([{ op: "type", text: "North" }, { op: "done", basis: ["type"], text: "Entered North" }], {
      keyboardFocus: () => ({ kind, rect: [10, 10, 230, 80] }),
      interpretDesktop: { reconcile: vi.fn() },
    });
    await ui.panel.submit("Type North into the current receiver.");
    const packet = ui.wireMessages[0] as { content: { text: string }[] }[];
    expect(JSON.parse(packet[1].content[0].text).keyboardFocus).toMatchObject({ kind });
    expect(ui.inputs).toMatchObject([{ action: "type", text: "North" }]);
    expect(ui.requests).toHaveLength(2);
    expect(ui.panel.state.reply?.text).toBe("Entered North");
  });

  it("leaves recovery from a changed keyboard receiver to the next live decision", async () => {
    const ui = fixture([
      { op: "type", receiver: "keyboard", text: "North" }, click, { op: "type", text: "South" },
      { op: "done", basis: ["type"], text: "Entered" },
    ], { keyboardFocus: inputs => ({ kind: inputs.length ? "editor" : "control", rect: [10, 10, 230, 80] }) });
    ui.desktopTarget.mockResolvedValueOnce({ ok: false, reason: "keyboard_target_changed" });
    await ui.panel.submit("Use the focused field.");
    expect(ui.inputs.map(v => v.action)).toEqual(["click", "type"]);
    expect(ui.inputs[1].text).toBe("South");
    expect(ui.requests[1].feedback).toContain("keyboard_target_changed");
  });

  it("reopens a reviewer’s unfinished work after a missed input and a different successful input", async () => {
    const ui = fixture([click, { ...click, y: 92 }, { op: "done", basis: ["click"], text: "Claimed both" },
      { op: "assess", remaining: ["Enable the first option"] },
      { ...click, verify: true, x: 127 },
      { op: "assess", remaining: [], basis: ["view", "click"], text: "Both enabled" },
    ], { reviewDisplayResult: true });
    ui.desktopTarget.mockResolvedValueOnce({ ok: false, reason: "changed" });
    await ui.panel.submit("Enable both options.");
    expect(ui.inputs.map(i => i.action)).toEqual(["click", "click"]);
    expect(ui.requests[3].displayReview).toBeDefined();
    const review = ui.wireMessages[3] as { content: { text: string }[] }[];
    const criteria = (ui.wireMessages[3] as { content: string }[])[0].content;
    expect(criteria).toContain("evaluate tool");
    expect(criteria).toContain("paragraphs");
    expect(criteria).not.toContain('{"op":"assess"');
    const evidence = JSON.parse(review[1].content[0].text);
    expect(criteria).not.toContain("last attempted input was NOT delivered");
    expect(evidence.notSent).toMatchObject([{ result: "not_sent", reason: "changed" }]);
    expect(JSON.stringify(evidence)).not.toContain("Claimed both");
    expect(ui.requests[4].openRequirements).toEqual(["Enable the first option"]);
    expect(ui.requests[4].displayNotes?.current).not.toContain("Enable the first option");
    expect(JSON.stringify(ui.requests[4].displayHistory)).not.toContain("Enable the first option");
    expect(ui.requests[4].displayReview).toBeUndefined();
    expect(ui.panel.state.reply?.text).toBe("Both enabled");
  });

  it("asks for prior wording without inheriting it as a fact or a command", async () => {
    const original = "My suggestion: type the word umbrella";
    const prepareReview = vi.fn();
    const ui = fixture([
      { op: "done", basis: ["view"], text: "Draft" },
      { op: "assess", basis: ["view"], remaining: [], text: original },
      { op: "done", basis: ["view"], text: "Unverified draft" },
      { op: "answers" },
      { op: "assess", basis: ["view"], remaining: [], text: original },
    ], { reviewDisplayResult: true, prepareReview });
    await ui.panel.submit("Suggest a word");
    await ui.panel.submit("Quote your answer.");
    expect(prepareReview.mock.calls).toEqual([
      [ui.requests[1].submissionID, "observations"], [ui.requests[3].submissionID, "lookup"],
    ]);
    const [operator, review, retrieved] = ui.wireMessages.slice(2).map(wire =>
      JSON.parse((wire as {content:{text:string}[]}[])[1].content[0].text));
    expect(JSON.stringify(operator)).toContain(original);
    expect(review.dialogue).toContainEqual({ speaker: "assistant", replyAvailable: true, messageID: 2 });
    expect(JSON.stringify(review)).not.toContain(original);
    expect(JSON.stringify(review)).not.toContain("Unverified draft");
    expect(retrieved.dialogue).toEqual(operator.dialogue);
    expect(retrieved.evidenceProvided).toContain("dialogue");
    expect(JSON.stringify(ui.wireMessages[4])).not.toContain("replyAvailable");
    expect(retrieved.request).toBe("Quote your answer.");
    expect(retrieved.thisTurn).toEqual(review.thisTurn);
    expect(retrieved.receipts).toEqual({});
    expect(ui.panel.state.reply?.text).toBe(original);
    expect(ui.inputs).toHaveLength(0);
    expect(ui.requests).toHaveLength(4);
  });

  it("never treats a reply lookup as a device operation or a source of new permissions", async () => {
    const ui = fixture([
      { op: "answers" },
      click,
      { op: "done", basis: ["click"], text: "draft" },
      { op: "answers" },
      { op: "answers" },
      { op: "assess", basis: ["click"], remaining: [], text: "Checked once" },
    ], { reviewDisplayResult: true });
    await ui.panel.submit("Click once");
    expect(ui.inputs.map(i => i.action)).toEqual(["click"]);
    expect(ui.panel.state.reply?.text).toBe("Checked once");
    expect(ui.requests).toHaveLength(3);
    expect(ui.wireMessages).toHaveLength(6);
  });

  it("uses only remaining work from an unfinished review, keeping proof strict on completion", async () => {
    const partial = { op: "assess", remaining: ["Check the result"], basis: ["unrecognized"], text: "Unused" } as const;
    const decode = (extra: object, review = true) =>
      decodeDisplayCommand(JSON.stringify({ ...partial, ...extra }), undefined, review);
    expect(decode({})).toEqual({ op: "observe", remaining: ["Check the result"] });
    expect(() => decode({ remaining: [] })).toThrow();
    expect(() => decode({ remaining: [], basis: [] })).toThrow();
    expect(() => decode({ remaining: [""] })).toThrow();
    expect(() => decode({ steps: [click] })).toThrow();
    expect(() => decode({ basis: [click] })).toThrow();
    expect(() => decode({}, false)).toThrow();
    const ui = fixture([{ ...click, verify: true },
      { ...partial, remaining: [...partial.remaining], basis: [...partial.basis] },
      { op: "done", basis: ["click"], text: "Confirmed" },
      { op: "assess", remaining: [], basis: ["view", "click"], text: "Verified" }], { reviewDisplayResult: true });
    await ui.panel.submit("Select the field and check it");
    expect(ui.inputs.map(input => input.action)).toEqual(["click"]);
    expect(ui.wireMessages).toHaveLength(4);
    expect(ui.requests[2].displayReview).toBeUndefined();
    expect(ui.requests[2].openRequirements).toContain("Check the result");
    expect(ui.panel.state.reply?.text).toBe("Verified");
  });

  it("identifies a missing review answer on the very next request without another input", async () => {
    const ui = fixture([
      click, { op: "done", basis: ["click"], text: "Unverified draft" },
      { op: "assess", remaining: [], basis: ["click"] },
      { op: "assess", remaining: [], basis: ["click"], text: "The option is selected" },
    ], { reviewDisplayResult: true });
    await ui.panel.submit("Select the option");
    expect(ui.inputs.map(item => item.action)).toEqual(["click"]);
    expect(ui.wireMessages).toHaveLength(4);
    expect(JSON.stringify(ui.wireMessages[3])).toContain("nonempty paragraphs");
    expect(ui.panel.state.reply?.text).toBe("The option is selected");
  });

  it("keeps original, delivered and observed pictures without a text recognition service", () => {
    const journal = new DisplayJournal();
    const { current } = journal.begin("inspect", "q", new Set());
    const view = { current: () => true, layout: { activeDisplayID: 1, generation: 1 }, image: image("one") } as DesktopObservation;
    journal.observe(current, view);
    journal.sent(current, { command: click, result: "sent", displayID: 1, targetLabel: "Inbox" });
    const after = { ...view, image: image("two") };
    journal.observe(current, after);
    journal.observe(current, { ...view, image: image("three") }, "inspect");
    expect(current.before).toBe(1);
    expect(current.delivered[0].after).toBe(2);
    expect(current.views).toEqual([{ id: 3, source: "inspect", displayID: 1 }]);
    expect(journal.initialForReview(after)).toEqual({ id: 1, image: view.image });
    journal.begin("new", "r", new Set());
    expect(journal.recall([1, 2, 3])).toEqual([]);
  });

  it("waits for the last picture's text in a paired review without taking another action", async () => {
    const readVisible = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockImplementationOnce(async () => {
      await new Promise(resolve => setTimeout(resolve, 24));
      return [{ text: "Updated: 7", box: [0.1, 0.2, 0.3, 0.1] }];
    });
    const ui = fixture([click, { op: "type", text: "answer", verify: true },
      { op: "assess", remaining: [], basis: ["click", "type"], text: "Checked" },
    ], { reviewLabel: "Report", reviewDisplayResult: true, readVisible });
    await ui.panel.submit("Change the selected title and check it");
    const body = JSON.parse((ui.wireMessages[2] as { content: { text: string }[] }[])[1].content[0].text);
    expect(body.currentReading).toEqual({ id: 3, visible: [{ x: 10, y: 20, text: "Updated: 7" }] });
    expect(body.thisTurn.delivered.at(-1).after).toBe(body.currentReading.id);
    expect(readVisible).toHaveBeenCalledTimes(3);
    expect(ui.inputs.map(i => i.action)).toEqual(["click", "type"]);
  });

  it("allows cancellation and falls back to pictures when recognition stalls, without discarding a late reading", async () => {
    const journal = new DisplayJournal();
    const { current } = journal.begin("read", "q", new Set());
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const view = { current: () => true, currentLayout: () => undefined,
      layout: { activeDisplayID: 1, generation: 1, revision: 1, captureTime: 10, size: [800, 600], displays: [] }, image: image("a"),
      readVisible: async () => { await gate; return [{ text: "later", box: [0, 0, 1, 1] }]; },
    } as DesktopObservation;
    journal.observe(current, view);
    const cancel = new AbortController();
    const waiting = journal.settleReading(view, cancel.signal);
    cancel.abort();
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    await journal.settleReading(view, AbortSignal.timeout(1500));
    expect(journal.matchingReading(view)).toBeUndefined();
    expect(journal.recall([1])).toEqual([{ id: 1, image: view.image }]);
    finish();
    await journal.settleReading(view, AbortSignal.timeout(1500));
    expect(journal.matchingReading(view)?.visible?.[0].text).toBe("later");
  });

  it("retains the picture on a recognizer failure", async () => {
    const journal = new DisplayJournal();
    const { current } = journal.begin("read", "q", new Set());
    const view = { current: () => true, layout: { activeDisplayID: 1, generation: 1 }, image: image("here"),
      readVisible() { throw Error("unavailable"); },
    } as unknown as DesktopObservation;
    journal.observe(current, view);
    await journal.settleReading(view, new AbortController().signal);
    expect(journal.recall([1])).toEqual([{ id: 1, image: view.image }]);
    expect(journal.matchingReading(view)).toBeUndefined();
  });

  it("flags the last undelivered attempt for review without reissuing it", async () => {
    const ui = fixture([click, { op: "done", text: "Claimed", basis: ["view"] },
      { op: "assess", remaining: [], basis: ["view"], text: "Already active" }], { reviewDisplayResult: true });
    ui.desktopTarget.mockResolvedValueOnce({ ok: false, reason: "changed" });
    await ui.panel.submit("Check if this option is active");
    expect(JSON.stringify(ui.wireMessages.at(-1))).toContain("last attempted input was NOT delivered");
    expect(ui.inputs).toHaveLength(0);
  });

  it("projects current text onto a changed grid and shares only the same view's OCR work", async () => {
    const journal = new DisplayJournal();
    const { current } = journal.begin("edit", "q", new Set());
    const readVisible = vi.fn(async () => [{ text: "Item", box: [0.25, 0.25, 0.25, 0.25] as const }]);
    const view = (width: number, offset = 0, active = true) => ({
      current: () => active, image: image(String(width)),
      layout: { activeDisplayID: 3, generation: 10, displays: [
        { role: "main", available: true, displayID: 3, imageRect: [offset, 20, width, 800] },
      ] }, readVisible,
    }) as unknown as DesktopObservation;
    const signal = new AbortController().signal;
    const regular = view(1200);
    journal.observe(current, regular);
    expect(await journal.currentText(regular, signal)).toEqual([["Item", 450, 320, 300, 200]]);
    expect(readVisible).toHaveBeenCalledOnce();
    const detail = view(2048, 40);
    expect(await journal.currentText(detail, signal)).toEqual([["Item", 808, 320, 512, 200]]);
    expect(readVisible).toHaveBeenCalledTimes(2);
    expect(await journal.currentText(view(1000, 0, false), signal)).toBeUndefined();
    expect(await journal.currentText(regular, AbortSignal.abort())).toBeUndefined();
    expect(readVisible).toHaveBeenCalledTimes(2);
  });
  it("delivers only an explicit current label via the normal display and input revisions", async () => {
    const ui = fixture([
      { op: "inspect" }, { op: "click", labelRef: "• Work items" },
      { op: "done", text: "Opened it.", basis: ["click"] },
    ], { inspectionScale: 2, readVisible: async () => [{ text: "• Work items", box: [0.25,0.25,0.5,0.5] }] });
    await ui.panel.submit("Open Work items");
    expect(ui.requests[1].visibleText).toEqual([["• Work items",400,300,400,300]]);
    expect(ui.inputs).toHaveLength(1);
    expect(ui.inputs[0]).toMatchObject({ action: "click", displayID: 1, generation: 3, inputRevision: 8, x: 400, y: 300 });
    expect(ui.requests.at(-1)?.displayHistory?.at(-1)?.command).toEqual({ op: "click", x: 400, y: 300 });
  });
  it("separates measured controls but preserves the exact original line for reading", async () => {
    const readVisible: DesktopObservation["readVisible"] = async () => [{
      text: "Back Next", box: [0,0.2,0.9,0.2],
      runs: [{ text: "Back", box: [0,0.2,0.25,0.2] }, { text: "Next", box: [0.5,0.2,0.4,0.2] }],
    }];
    const ui = fixture([{op:"inspect"}, {op:"click",labelRef:"Next"}, {op:"done", text:"OK", basis:["click"]}],
      {readVisible,inspectionScale:2});
    await ui.panel.submit("Use Next.");
    const marks = ui.requests[1].visibleText;
    expect(marks).toEqual([["Back",100,180,200,120],["Next",560,180,320,120]]);
    expect(ui.inputs).toHaveLength(1);
    expect(ui.inputs[0]).toMatchObject({action:"click",x:560,y:180});
    expect(ui.requests.at(-1)?.displayReadings?.flatMap(frame => frame.visible?.map(row => row.text) ?? []))
      .toContain("Back Next");
    expect(() => decodeDisplayCommand('{"op":"click","labelRef":"Back Next"}',
      ui.requests[1].desktop, false, marks)).toThrow();
  });
  it("binds each label ID to exactly one live row even if another picture is pixel-identical", () => {
    let current = true;
    const view = { current: () => current, layout: { activeDisplayID: 3,
      displays: [{ role: "main", available: true, displayID: 3, imageRect: [2,8,800,600] }] } } as unknown as DesktopObservation;
    const line = { text: "• 颜色 ⑥♥", box: [0.25,0.25,0.5,0.5] as [number,number,number,number] };
    const rows = textBoxes(view, [line])!;
    const indexed = liveLabels(view, rows)!;
    const labelId = indexed[0][5];
    expect(labelId).toEqual(expect.any(String));
    expect(liveLabels(view, rows)).toEqual(indexed);
    const read = (params = {}, list = rows, live = view, review = false) =>
      decodeDisplayCommand(JSON.stringify({op:"click", labelId, ...params}), live, review, list);
    expect(read({verify:true,confirm:"Proceed?"})).toEqual({op:"click",x:402,y:308,verify:true,confirm:"Proceed?"});
    expect(read({op:"move"})).toEqual({op:"move",x:402,y:308});
    expect(read({op:"scroll",direction:"down",pixels:140})).toEqual({op:"scroll",x:402,y:308,dx:0,dy:-140});
    expect(read({button:"right",count:2})).toEqual({op:"click",x:402,y:308,button:"right",count:2});
    for (const p of [{labelId:1}, {labelId:""}, {op:"key"}, {labelRef:line.text}, {button:"invalid"}, {x:1,y:1}, {count:4}])
      expect(() => read(p)).toThrow();
    const duplicate = textBoxes(view, [line, line])!;
    expect(liveLabels(view, duplicate)?.every(row => row.length === 5)).toBe(true);
    const later = textBoxes(view, [line])!;
    expect(liveLabels(view, later)?.[0][5]).not.toBe(labelId);
    expect(() => read({}, later)).toThrow();
    expect(() => read({}, [...rows])).toThrow();
    expect(() => read({}, rows, {...view})).toThrow();
    expect(() => read({}, rows, view, true)).toThrow();
    current = false;
    expect(() => read()).toThrow();
  });

  it("never substitutes a partial, ambiguous, mixed or historical label for a target", () => {
    let current = true;
    const view = { current: () => current, layout: { activeDisplayID: 3,
      displays: [{ role: "main", available: true, displayID: 3, imageRect: [2,8,800,600] }] } } as unknown as DesktopObservation;
    const line = { text: "• Work items", box: [0.25,0.25,0.5,0.5] as [number,number,number,number] };
    const rows = textBoxes(view, [line])!;
    const read = (params = {}, list = rows, live = view, review = false) =>
      decodeDisplayCommand(JSON.stringify({op:"click", labelRef:line.text, ...params}), live, review, list);
    expect(read({verify:true,confirm:"Proceed?"})).toEqual({op:"click",x:402,y:308,verify:true,confirm:"Proceed?"});
    expect(read({op:"move"})).toEqual({op:"move",x:402,y:308});
    expect(read({op:"scroll",dy:200})).toEqual({op:"scroll",x:402,y:308,dy:200});
    expect(read({modifiers:["command"],button:"right",expectedTitle:"Another"})).toMatchObject(
      {op:"click",x:402,y:308,modifiers:["command"],button:"right",expectedTitle:"Another"});
    for (const params of [{labelRef:"Work items"}, {labelRef:""}, {op:"type"}, {at:"pointer"}, {count:0},
        {modifiers:["bad"]}, {button:"unknown"}, {x:0,y:2}, {x:0}, {y:9}, {expectedTitle:""}]) {
      expect(() => read(params)).toThrow();
    }
    expect(() => read({}, [...rows])).toThrow();
    expect(() => read({}, textBoxes(view,[line,line]))).toThrow();
    expect(() => read({}, rows, {...view})).toThrow();
    expect(() => read({}, rows, view, true)).toThrow();
    current = false;
    expect(() => read()).toThrow();
  });
  it("recovers labels that completed during a second read without borrowing a previous frame", async () => {
    const journal = new DisplayJournal();
    const life = new AbortController();
    let current = true;
    let resolve!: (value: unknown) => void;
    const readVisible = vi.fn(() => new Promise(done => { resolve = done; }));
    const view = { current: () => current, readVisible, layout: { activeDisplayID: 3,
      displays: [{ role: "main", available: true, displayID: 3, imageRect: [0,0,800,600] }] } } as unknown as DesktopObservation;
    expect(await journal.currentText(view, life.signal)).toBeUndefined();
    expect(journal.recognizedText(view, life.signal)).toBeUndefined();
    resolve([{ text: "Item", box: [0.25,0.25,0.5,0.5] }]);
    await Promise.resolve();
    expect(journal.recognizedText(view, life.signal)).toEqual([["Item",400,300,400,300]]);
    expect(journal.recognizedText({ ...view }, life.signal)).toBeUndefined();
    expect(journal.recognizedText(view, AbortSignal.abort())).toBeUndefined();
    current = false;
    expect(journal.recognizedText(view, life.signal)).toBeUndefined();
    expect(readVisible).toHaveBeenCalledOnce();
  });
  it("supplements live gaps only and preserves the original boxes and duplicate ambiguity", async () => {
    const journal = new DisplayJournal();
    const row = (text: string, x: number) => ({ text, box: [x, 0.2, 0.1, 0.1] as const });
    let current = true;
    const signal = new AbortController().signal;
    const readSmallText = vi.fn(async () => [row("Changed", 0.215), row("Tools", 0.4), row("More", 0.65)]);
    const view = { current: () => current, readVisible: async () => [row("More", 0.2)],
      readSmallText, layout: { activeDisplayID: 3,
        displays: [{ role: "main", available: true, displayID: 3, imageRect: [0,0,800,600] }] } } as unknown as DesktopObservation;
    expect(await journal.currentText(view, signal)).toEqual([["More",200,150,80,60]]);
    expect(readSmallText).not.toHaveBeenCalled();
    await Promise.all([journal.readSmallText(view, signal), journal.readSmallText(view, signal)]);
    const labels = journal.recognizedText(view, signal);
    expect(labels).toEqual([["More",200,150,80,60],["Tools",360,150,80,60],["More",560,150,80,60]]);
    expect(readSmallText).toHaveBeenCalledOnce();
    expect(liveLabels(view, labels)?.map(row => row.length)).toEqual([5, 6, 5]);
    expect(journal.recognizedText({ ...view }, signal)).toBeUndefined();
    expect(journal.recognizedText(view, AbortSignal.abort())).toBeUndefined();
    current = false;
    expect(journal.recognizedText(view, signal)).toBeUndefined();
  });

  it("drops a delayed current text result when the original display is no longer current", async () => {
    let current = true;
    const view = { current: () => current, readVisible: async () => {
      current = false;
      return [{ text: "Old", box: [0.1,0.1,0.12,0.1] }];
    }, layout: { displays: [{ role: "main", available: true, displayID: 3, imageRect: [0,0,800,600] }] } } as unknown as DesktopObservation;
    expect(await new DisplayJournal().currentText(view, new AbortController().signal)).toBeUndefined();
  });

  it("links finished OCR only to an identical active view and display generation", async () => {
    const journal = new DisplayJournal();
    const { current } = journal.begin("question", "q", new Set());
    const view = {
      current: () => true, currentLayout: () => undefined,
      layout: { activeDisplayID: 1, generation: 10, revision: 1, captureTime: 10, size: [800, 600], displays: [] }, image: image("picture"),
      readVisible: async () => [{ text: "Now: 9", box: [0.11, 0.3, 0.4, 0.1] }],
    } as DesktopObservation;
    journal.observe(current, view);
    expect(journal.matchingReading(view)).toBeUndefined();
    await Promise.resolve();
    expect(journal.matchingReading(view)).toEqual({ id: 1, visible: [{ x: 11, y: 30, text: "Now: 9" }] });
    for (const mismatch of [
      { image: image("next picture") }, { current: () => false },
      { layout: { ...view.layout, activeDisplayID: 2 } }, { layout: { ...view.layout, generation: 11 } },
    ]) expect(journal.matchingReading({ ...view, ...mismatch })).toBeUndefined();
    journal.finish("completed");
    expect(journal.matchingReading(view)).toBeUndefined();
  });

  it("does not accept an HTTP response format label on the realtime stream", async () => {
    const ui = fixture([
      { ...click, type: "json_object" } as unknown as DisplayCommand,
      { op: "ask", text: "Please confirm." },
    ]);
    await ui.panel.submit("Change the selection.");
    expect(ui.inputs).toEqual([]);
    expect(ui.wireMessages).toHaveLength(2);
    expect(ui.panel.state.reply?.text).toBe("Please confirm.");
  });

  it("repairs invalid review records past the second failure without replaying a delivered action", async () => {
    const ui = fixture([
      click,
      { op: "done", basis: ["click"], text: "Unverified draft" },
      { op: "done", basis: ["unknown"], text: "Rejected draft" } as unknown as DisplayCommand,
      { op: "done", basis: ["click"], text: "Rejected draft", other: "unknown" } as unknown as DisplayCommand,
      { op: "done", basis: ["click"], text: "Confirmed by the new state" },
    ], { reviewDisplayResult: true });
    await ui.panel.submit("Change the selected option.");
    expect(ui.panel.state.reply?.text).toBe("Confirmed by the new state");
    expect(ui.inputs.map(v => v.action)).toEqual(["click"]);
    expect(ui.wireMessages).toHaveLength(5);
    expect(JSON.stringify(ui.wireMessages[3])).toContain("Invalid basis");
    expect(JSON.stringify(ui.wireMessages[4])).toContain("extra_fields");
    expect(JSON.stringify(ui.wireMessages.slice(2))).not.toContain("Unverified draft");
    expect(JSON.stringify(ui.wireMessages.slice(2))).not.toContain("Rejected draft");
  });

  it("accepts prior actions as evidence for a follow-up, without implying delivery this turn", async () => {
    const ui = fixture([
      click, { op: "done", basis: ["click"], text: "read" }, { op: "done", basis: ["click"], text: "read" },
      { op: "done", basis: ["click"], text: "notes" }, { op: "done", basis: ["click"], text: "three notes" },
    ], { reviewDisplayResult: true });
    await ui.panel.submit("Read the notifications");
    await ui.panel.submit("What did they say?");
    expect(ui.panel.state.reply?.text).toBe("three notes");
    expect(ui.requests.at(-1)?.displayReview?.proposal.text).toBe("notes");
    expect(ui.requests.at(-1)?.displayReceipts).toEqual({});
    expect(ui.inputs).toHaveLength(1);
  });

  it("can repair repeated references to missing evidence without terminating the task", async () => {
    const missing = { op: "done", basis: ["click"], text: "done" } as DisplayCommand;
    const ui = fixture([missing, missing, missing, click, missing]);
    await ui.panel.submit("Click");
    expect(ui.requests).toHaveLength(5);
    expect(ui.inputs).toHaveLength(1);
    expect(ui.panel.state.phase).toBe("done");
  });

  it("retains the actual target and reading of an unlabelled click even while recalling other frames", async () => {
    const ui = fixture([
      click, { op: "done", basis: ["click"], text: "OK" },
      { op: "recall", ids: [1] }, { op: "done", basis: ["view"], text: "OK" },
    ], {
      reviewLabel: "Seen on device",
      readVisible: vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([
        { text: "Only on page 2", box: [0.1, 0.2, 0.2, 0.02] },
      ]),
    });
    await ui.panel.submit("Read");
    await ui.panel.submit("Compare these", true);
    for (const wire of ui.wireMessages.slice(-2)) {
      const item = JSON.parse((wire as {content:{text:string}[]}[])[1].content[0].text);
      expect(item.request).toBe("Compare these");
      expect(item.dialogue.some((row: { message: string }) => row.message === "Read")).toBe(true);
      expect(item.earlierTargets).toEqual([
        { historyIndex: 0, request: "Read", targets: [{ label: "Seen on device", observation: 2,
          position: { display: 1, leftPercent: 20, topPercent: 17 } }] },
      ]);
      expect(item.receipts).toEqual({});
    }
    expect(ui.requests.at(-1)!.displayReadings).toEqual([
      { id: 2, newlyVisible: [{ x: 10, y: 20, text: "Only on page 2" }] },
    ]);
    expect(ui.requests.at(-1)!.displayTurns?.[0].delivered).toMatchObject([
      { op: "click", targetLabel: "Seen on device", after: 2 },
    ]);
    expect(ui.inputs).toHaveLength(1);
  });

  it("retains requested read-only views across scales and displays without treating them as receipts", async () => {
    const values = ["overview", "magnified", "repaint", "updated", "second display", "next turn"];
    const ui = fixture([
      { op: "inspect" }, { op: "wait", ms: 1 }, { op: "observe" }, { op: "peek", displayID: 2 },
      { op: "done", basis: ["view"], text: "I saw both." },
      { op: "recall", ids: [2, 3, 4, 5] }, { op: "done", basis: ["view"], text: "Both." },
    ], { inspectionScale: 2, readVisible: async () => [{
      box: [0.2, 0.2, 0.25, 0.025], text: values.shift()!,
    }] });
    await ui.panel.submit("Inspect and compare both screens.");
    await ui.panel.submit("What was in the earlier view?");
    const request = ui.requests.at(-1)!;
    expect(request.displayTurns?.[0]).toMatchObject({ before: 1, operations: {}, delivered: [], views: [
      { id: 2, source: "inspect", displayID: 1 }, { id: 3, source: "wait", displayID: 1 },
      { id: 4, source: "observe", displayID: 1 }, { id: 5, source: "peek", displayID: 2 },
    ] });
    expect(request.displayRecall?.map(frame => frame.id)).toEqual([2, 3, 4, 5]);
    expect(request.displayReadings?.flatMap(row => row.visible?.map(l => l.text) ?? []))
      .toEqual(["overview", "magnified", "repaint", "updated", "second display"]);
    expect(ui.inputs).toHaveLength(0);
  });

  it.each(["joint", "fallback"] as const)("binds the %s evidence choice to the latest request", async mode => {
    const source = vi.fn(async () => "history" as const);
    const scope = { kind: "direct" as const, recipient: "assistant" as const };
    const withHistory = vi.fn(async () => ({ scope, source: mode === "joint" ? "history" as const : undefined }));
    const ui = fixture([
      { ...click, verify: true }, { op: "assess", remaining: [], basis: ["click"], text: "Opened" },
      { op: "assess", remaining: [], basis: ["view"], text: "Previously" },
    ], { reviewDisplayResult: true, interpretDesktop: { source, reconcile: vi.fn() },
      scopeReader: { classify: async () => scope, withHistory } });
    await ui.panel.submit("Open");
    await ui.panel.submit("What did I see?");
    expect(withHistory).toHaveBeenCalledOnce();
    expect(source).toHaveBeenCalledTimes(mode === "joint" ? 0 : 1);
    expect(ui.requests[2].displayReview?.proposal.op).toBe("history");
    expect(JSON.stringify(ui.wireMessages.at(-1))).not.toContain("image_url");
    expect(ui.inputs).toHaveLength(1);
  });

  it("resolves a follow-up from delivered observations without exposing the current desktop or sending input", async () => {
    const source = vi.fn(async () => "history" as const);
    const ui = fixture([
      { ...click, verify: true }, { op: "assess", remaining: [], basis: ["click"], text: "Opened" },
      { op: "assess", remaining: [], basis: ["view"], text: "Original contents" },
    ], { reviewLabel: "Earlier item", reviewDisplayResult: true,
      readVisible: vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([
        { text: "Original contents", box: [0.1, 0.2, 0.2, 0.02] },
      ]).mockResolvedValueOnce([{ text: "Unrelated live item", box: [0.1, 0.2, 0.2, 0.02] }]),
      interpretDesktop: { source, reconcile: vi.fn() } });
    await ui.panel.submit("Open the earlier item");
    await ui.panel.submit("Describe what it said");
    expect(source).toHaveBeenCalledOnce();
    expect(source.mock.calls[0]).toMatchObject([
      { instruction: "Describe what it said" }, [{ delivered: [{ targetLabel: "Earlier item", after: 2 }] }],
      expect.any(AbortSignal),
    ]);
    expect(ui.requests).toHaveLength(3);
    expect(ui.requests[2].displayReview?.proposal.op).toBe("history");
    const parts = (ui.wireMessages[2] as { content: { text: string }[] }[])[1].content;
    expect(parts).toHaveLength(1);
    expect(parts[0].text).toContain("Original contents");
    expect(parts[0].text).not.toContain("Unrelated live item");
    const context = JSON.parse(parts[0].text);
    expect(context).not.toHaveProperty("keyboardFocus");
    expect(context).not.toHaveProperty("currentReading");
    expect(context).not.toHaveProperty("thisTurn");
    expect(ui.inputs).toHaveLength(1);
    expect(ui.panel.state.phase).toBe("done");
  });

  it.each(["missing", "after a picture", "message"] as const)(
    "keeps the review on historical evidence after a %s read", async mode => {
      const ui = fixture([
        { ...click, verify: true }, { op: "assess", remaining: [], basis: ["click"], text: "Opened" },
        { op: "recall", ids: [mode === "missing" ? 909 : 2] },
        mode === "message" ? { op: "read_history", messageID: 1 } :
          { op: "read_history", taskID: 1, section: "request" },
        { op: "assess", remaining: [], basis: ["view"], text: "Earlier wording" },
      ], { reviewDisplayResult: true,
        interpretDesktop: { source: async () => "history", reconcile: vi.fn() } });
      await ui.panel.submit("Open an item");
      await ui.panel.submit("Report earlier wording");
      expect(ui.requests[4].displayReview?.proposal.op).toBe("history");
      expect(ui.requests[4].historyPage?.items).toEqual(["Open an item"]);
      if (mode === "missing") expect(ui.requests[3].displayReview?.proposal.op).toBe("history");
      for (const i of mode === "missing" ? [3, 4] : [4]) {
        const blocks = (ui.wireMessages[i] as { content: { text: string }[] }[])[1].content;
        expect(blocks).toHaveLength(1);
        const packet = JSON.parse(blocks[0].text);
        expect(packet).not.toHaveProperty("thisTurn");
        expect(packet).not.toHaveProperty("pointerPixels");
      }
      expect(ui.inputs).toHaveLength(1);
      expect(ui.panel.state.reply?.text).toBe("Earlier wording");
    });

  it("reuses a single observation across archive pages and samples again before resuming live input", async () => {
    const ui = fixture([
      { ...click, verify: true }, { op: "assess", remaining: [], basis: ["click"], text: "Opened" },
      { op: "read_history", messageID: 1 },
      () => {
        ui.repaint("Changed during history review");
        return { op: "read_history", taskID: 1, section: "request" };
      },
      { op: "assess", remaining: ["Use the updated live picture"] },
      { ...click, x: 113, verify: true }, { op: "assess", remaining: [], basis: ["click"], text: "Opened again" },
    ], { reviewDisplayResult: true,
      interpretDesktop: { source: async () => "history", reconcile: vi.fn() } });
    await ui.panel.submit("Open an item");
    await ui.panel.submit("Review the prior request and open another item");
    expect(ui.requests[3].desktop).toBe(ui.requests[2].desktop);
    expect(ui.requests[4].desktop).toBe(ui.requests[2].desktop);
    expect(ui.requests[5].desktop?.image).not.toBe(ui.requests[2].desktop?.image);
    expect(ui.requests[5].displayReview).toBeUndefined();
    expect(ui.inputs.map(input => input.action)).toEqual(["click", "click"]);
    expect(ui.panel.state.reply?.text).toBe("Opened again");
  });

  it("transfers tabs as literal text independently of the Tab key", async () => {
    const text = "\t甲\tB\r\n🙂\t";
    const ui = fixture([{ op: "type", text }, { op: "key", key: "tab" },
      { op: "done", text: "OK", basis: ["type", "key"] }]);
    await ui.panel.submit("Enter the literal text and move focus");
    expect(ui.inputs).toMatchObject([{ action: "type", text }, { action: "key", key: "tab" }]);
  });

  it("pages earlier evidence in a historical review without exposing the newly opened window", async () => {
    const readVisible = vi.fn().mockResolvedValue([{ text: "New private window", box: [0.1, 0.2, 0.3, 0.03] }])
      .mockResolvedValueOnce([{ text: "Old heading", box: [0.1, 0.2, 0.3, 0.03] }])
      .mockResolvedValueOnce([{ text: "Old private window", box: [0.1, 0.2, 0.3, 0.03] }]);
    const ui = fixture([
      { ...click, verify: true }, { op: "assess", remaining: [], basis: ["click"], text: "Opened" },
      { op: "read_history", text: "private" }, { op: "read_history", taskID: 2, section: "screen" },
      { op: "recall", ids: [3, 2] }, { op: "done", basis: ["view"], text: "Earlier wording" },
    ], { readVisible, reviewDisplayResult: true,
      interpretDesktop: { source: async () => "history", reconcile: vi.fn() } });
    await ui.panel.submit("Open an item");
    await ui.panel.submit("Report earlier wording");
    expect(ui.requests[3].historyPage?.readings.map(row => row.id)).toEqual([2]);
    expect(ui.requests[4].historyPage).toBeUndefined();
    expect(ui.requests[5].displayRecall?.map(row => row.id)).toEqual([2]);
    expect(JSON.stringify(ui.wireMessages.slice(2))).not.toContain("New private window");
    expect(ui.inputs).toHaveLength(1);
    expect(ui.panel.state.reply?.text).toBe("Earlier wording");
  });

  it.each(["live", "unavailable", "history"] as const)("can still do new work after a %s evidence decision", async mode => {
    const source = vi.fn(async () => {
      if (mode === "unavailable") throw new Error("disconnected");
      return mode;
    });
    const ui = fixture([
      { ...click, verify: true }, { op: "assess", remaining: [], basis: ["click"], text: "Opened" },
      ...(mode === "history" ? [{ op: "assess" as const, remaining: ["Open another item now"] }] : []),
      { ...click, x: 112, verify: true }, { op: "assess", remaining: [], basis: ["click"], text: "Opened the next item" },
    ], { reviewLabel: "Earlier item", reviewDisplayResult: true,
      interpretDesktop: { source, reconcile: vi.fn() } });
    await ui.panel.submit("Open the earlier item");
    await ui.panel.submit("Open the next item now");
    expect(source).toHaveBeenCalledOnce();
    expect(ui.inputs.map(s => s.action)).toEqual(["click", "click"]);
    expect(ui.requests.at(-2)?.displayReview).toBeUndefined();
    expect(ui.requests.at(-1)?.displayReceipts).toEqual({ click: 1 });
    expect(ui.panel.state.phase).toBe("done");
  });

  it("pairs the initial and final pictures of named visits only in this task's independent review", async () => {
    const ui = fixture([
      click, { op: "type", text: "answer", verify: true },
      { op: "assess", remaining: [], basis: ["click", "type"], text: "Checked" },
      { op: "done", basis: ["view"], text: "Draft" },
      { op: "assess", remaining: [], basis: ["view"], text: "Current" },
    ], { reviewLabel: "Calendar", reviewDisplayResult: true });
    await ui.panel.submit("Open the selected page and change its title");
    const before = image("Display 1: Initial view");
    const after = image("Display 1: Field contains answer");
    const parts = (i: number) => (ui.wireMessages[i] as { content: {text: string; image_url?: {url: string}}[] }[])[1].content;
    expect(ui.requests[2].displayReview?.initial).toEqual({ id: 1, image: before });
    expect(parts(2).slice(1).map(item => item.image_url?.url)).toEqual([before, after]);
    expect(JSON.parse(parts(2)[0].text).imageOrder).toEqual([{ before: 1 }, { current: true }]);
    expect(parts(2)[0].text).not.toContain(before);
    await ui.panel.submit("Which title do you see?");
    expect(ui.requests[4].displayReview?.initial).toBeUndefined();
    expect(parts(4).slice(1).map(item => item.image_url?.url)).toEqual([after]);
    expect(ui.inputs.map(v => v.action)).toEqual(["click", "type"]);
  });

  it("does not duplicate an identical frame after a named visit", async () => {
    const ui = fixture([
      { ...click, verify: true },
      { op: "assess", remaining: [], basis: ["click"], text: "Checked" },
    ], { reviewLabel: "Calendar", reviewDisplayResult: true });
    await ui.panel.submit("Focus Calendar");
    expect(ui.requests[1].displayObservations?.delivered[0].targetLabel).toBe("Calendar");
    expect(ui.requests[1].displayReview?.initial).toBeUndefined();
    expect(JSON.stringify(ui.wireMessages[1])).not.toContain("imageOrder");
  });

  it("pairs changed text with its receipt and reviews a single latest picture, even across follow-ups", async () => {
    const stable = { box: [0.1, 0.1, 0.2, 0.02] as [number, number, number, number], text: "side bar" };
    const after = { ...stable, text: "The new address is Maple 2" };
    const views = [[stable], [stable, after], [stable, after]];
    const original = { x: 10, y: 10, text: stable.text };
    const addition = { x: 10, y: 10, text: after.text };
    const ui = fixture([
      { op: "type", text: "Maple 2" },
      { op: "done", basis: ["type"], text: "Saved Maple 5" },
      { op: "done", basis: ["type"], text: "Saved Maple 2" },
      { op: "done", basis: ["view"], text: "Maple 5" },
      { op: "recall", ids: [1, 2] },
      { op: "done", basis: ["view"], text: "Maple 2" },
    ], { reviewDisplayResult: true, readVisible: async () => views.shift() });
    await ui.panel.submit("Change the address.");
    expect(ui.panel.state.reply?.text).toBe("Saved Maple 2");
    expect(ui.requests[2].freshVisual).toBe(true);
    expect(ui.requests[2].displayReview?.proposal.text).toBe("Saved Maple 5");
    expect(ui.requests[2].displayReadings).toEqual([{ id: 1, visible: [original] }, { id: 2, newlyVisible: [addition] }]);
    expect(JSON.stringify(ui.wireMessages[2])).toContain(after.text);
    expect(JSON.stringify(ui.wireMessages[2])).not.toContain("Saved Maple 5");
    const reviewBody = JSON.parse((ui.wireMessages[2] as {content:{text:string}[]}[])[1].content[0].text);
    expect(reviewBody.currentReading).toEqual({ id: 2, visible: [original, addition] });
    expect(reviewBody.evidence[1]).toMatchObject({
      id: 2, following: { op: "type" }, newlyVisible: [[addition.x, addition.y, addition.text]],
    });
    expect(JSON.stringify(ui.wireMessages[2])).not.toContain(image("Display 1: Initial view"));
    expect(JSON.stringify(ui.wireMessages[2])).toContain(image("Display 1: Field contains Maple 2"));
    await ui.panel.submit("Which address did you enter?");
    expect(ui.requests[4].displayReadings).toEqual([{ id: 1, visible: [original] }, { id: 2, newlyVisible: [addition] }]);
    const [planning, review] = ui.wireMessages.slice(3, 5).map(wire =>
      JSON.parse((wire as {content:{text:string}[]}[])[1].content[0].text));
    expect(planning.request).toEqual("Which address did you enter?");
    expect(planning.screenText[1]).toEqual(reviewBody.evidence[1]);
    expect(review.proposedAction).toBe("done");
    expect(review.currentReading).toEqual({ id: 3, visible: [original, addition] });
    expect(review.evidence[1]).toEqual(planning.screenText[1]);
    expect(planning.receipts).toEqual({});
    expect(review.receipts).toEqual({});
    expect(ui.requests[5].displayReadings).toEqual([
      { id: 1, visible: [original] }, { id: 2, visible: [original, addition] },
    ]);
    expect(ui.panel.state.reply?.text).toBe("Maple 2");
    expect(ui.inputs).toHaveLength(1);
  });

  it.each(["stop", "pause", "hangup"] as const)("keeps listening through a %s from an auxiliary review", async op => {
    const ui = fixture([
      { op: "type", text: "one" },
      { op: "done", basis: ["type"], text: "Draft" },
      { op },
      { op: "done", basis: ["type"], text: "Confirm the value" },
      { op: "assess", remaining: [], basis: ["type"], text: "Entered one" },
    ], { reviewDisplayResult: true });
    ui.panel.listening(true);
    await ui.panel.submit("Type one.");
    expect(ui.requests[3].displayReview).toBeUndefined();
    expect(ui.inputs.map(item => item.action)).toEqual(["type"]);
    expect(ui.panel.state.reply?.text).toBe("Entered one");
    expect(ui.panel.state.listening).toBe(true);
  });

  it("discards input proposed from a review and works without a local text reading", async () => {
    const ui = fixture([
      { op: "type", text: "one" },
      { op: "done", basis: ["type"], text: "Draft" },
      click,
      { op: "done", basis: ["type"], text: "Check again" },
      { op: "done", basis: ["type"], text: "Entered one" },
    ], { reviewDisplayResult: true, readVisible: async () => { throw Error("Vision unavailable"); } });
    await ui.panel.submit("Type one.");
    expect(ui.requests[2].displayReadings).toBeUndefined();
    expect(ui.requests[3].freshVisual).toBe(true);
    expect(ui.requests[3].displayReview).toBeUndefined();
    expect(ui.requests[4].displayReview?.proposal.text).toBe("Check again");
    expect(ui.inputs.map(item => item.action)).toEqual(["type"]);
    expect(ui.panel.state.reply?.text).toBe("Entered one");
  });

  it("preserves quoted controls, negations and substrings in a later request without screening the wording", async () => {
    const note = "打开过的会话 A、B 和 C 的可见信息";
    const ui = fixture([
      { ...click, expectedTitle: "A", note },
      { op: "done", basis: ["click"], text: "已看过" },
      { op: "type", text: "别发，停止，清空画布，只读，帮助我点击" },
      { op: "done", basis: ["type"], text: "已输入这些字" },
      { op: "done", basis: ["view"], text: "各群的消息如下" },
    ]);
    const first = "先帮我查看，别发消息";
    const second = "把“别发，停止，清空画布，只读，帮助我点击”输入当前搜索框";
    const third = "总结这几个群今天分别发了什么消息。";
    await ui.panel.submit(first);
    await ui.panel.submit(second, true);
    await ui.panel.submit(third);
    expect(ui.inputs.map(x => x.action)).toEqual(["click", "type"]);
    expect(ui.inputs[1].text).toBe("别发，停止，清空画布，只读，帮助我点击");
    expect(ui.panel.state.phase).toBe("done");
    const current = ui.requests.at(-1)!;
    expect(current.instruction).toBe(third);
    expect(current.displayTurns?.map(v => v.request)).toEqual([first, second]);
    expect(current.displayTurns?.[0]).toMatchObject({
      observations: [note], operations: { click: 1 }, outcome: "completed",
      delivered: [{ op: "click", aimedAt: "A", receipt: 1, after: 2 }],
    });
    expect(current.displayReceipts).toEqual({});
    expect(JSON.stringify(ui.wireMessages.at(-1))).toContain(third);
    expect(JSON.stringify(ui.wireMessages.at(-1))).toContain(note);
    ui.expectDisplayOnly();
  });

  it("passes canvas state to the planner and only runs an explicit canvas command", async () => {
    const run = vi.fn(async () => "Updated");
    const state = { count: 2, selected: { id: 2, version: 6, visible: true, hasArtwork: true, drawing: true } };
    const ui = fixture([
      { op: "done", basis: ["view"], text: "这句是标题" },
      { op: "canvas", action: "draw", id: 2 },
      { op: "done", basis: ["canvas"], text: "Updated" },
    ], { canvases: { state: () => state, run } });
    await ui.panel.submit("解释“清空画布”的含义");
    expect(run).not.toHaveBeenCalled();
    const next = "让它更醒目";
    await ui.panel.submit(next, true);
    expect(ui.requests[1].canvasState).toEqual(state);
    const messages = ui.wireMessages[1] as { role: string; content: { type: string; text?: string }[] }[];
    const data = messages.find(row => row.role === "user")!.content.find(part => part.type === "text")!;
    expect(JSON.parse(data.text!).canvas).toEqual(state);
    expect(run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 2, action: "draw" }),
      next, expect.any(AbortSignal), expect.any(Function), undefined);
    expect(ui.panel.state.phase).toBe("done");
    ui.expectDisplayOnly();
  });

  it("lets the model choose confirmation independently of the receiver label", async () => {
    const ui = fixture([click, { op: "done", basis: ["click"], text: "Clicked." }], { reviewLabel: "Send" });
    await ui.panel.submit("Select the control called Send in the mock UI.");
    expect(ui.desktopInput).toHaveBeenCalledOnce();
    expect(ui.states.some(s => s.reviewId != null)).toBe(false);
    expect(ui.panel.state.phase).toBe("done");
  });

  it("can exceed forty planning decisions and native receipts without losing early evidence", async () => {
    const moves = Array.from({ length: 55 }, (_, i) => ({
      op: "move" as const, x: 10 + i, y: 20, ...(i === 0 && { note: "first observation" }),
    }));
    const ui = fixture([...moves, { op: "done", basis: ["move"], text: "Moved through the points." }]);
    await ui.panel.submit("Move through every indicated point.");
    expect(ui.inputs.map(i => i.x)).toEqual(moves.map(i => i.x * 2));
    expect(ui.requests).toHaveLength(56);
    expect(ui.requests.at(-1)?.displayReceipts).toEqual({ move: 55 });
    expect(ui.requests.at(-1)?.displayNotes?.current).toEqual(["first observation"]);
    expect(ui.panel.state.phase).toBe("done");
  });

  it("preserves the exact current pointer and checks the physical sample again before clicking", async () => {
    const cursorPosition: [number, number] = [201.75, 100.375];
    const ui = fixture([{ op: "click", at: "pointer" }, { op: "done", basis: ["click"], text: "Clicked." }], { cursorPosition });
    await ui.panel.submit("点击现在鼠标所在的位置");
    expect(ui.inputs).toMatchObject([{ action: "click", x: cursorPosition[0], y: cursorPosition[1] }]);
    expect(ui.panel.state.phase).toBe("done");
    const drift = fixture([{ op: "click", at: "pointer" }, { op: "ask", text: "Which point?" }], { cursorPosition, changeAfterHit: true });
    await drift.panel.submit("Click here.");
    expect(drift.inputs).toHaveLength(0);
  });

  it("treats identical commands with distinct identities as independent actions", async () => {
    const ui = fixture([click, click, click, { op: "done", basis: ["click"], text: "Three delivered clicks." }],
      { responseIDs: ["a1", "a2", "a3", "a4"] });
    await ui.panel.submit("Click the fixed target three separate times.");
    expect(ui.inputs).toHaveLength(3);
    expect(ui.requests.at(-1)?.displayReceipts).toEqual({ click: 3 });
    expect(ui.requests.at(-1)?.displayHistory?.map(r => r.receipt)).toEqual([1, 2, 3]);
    expect(ui.panel.state.phase).toBe("done");
  });

  it("never delivers a replayed response ID, including if the payload changes", async () => {
    const ui = fixture([click, { ...click, x: 133 }], { responseIDs: ["duplicate", "duplicate"] });
    await ui.panel.submit("Click two points.");
    expect(ui.requests).toHaveLength(2);
    expect(ui.inputs.map(i => i.x)).toEqual([200]);
    expect(ui.panel.state.phase).not.toBe("done");
  });

  it("handles structured stop events without interpreting those words in the answer", async () => {
    const { decodeDisplayCommand } = await import("../src/main/side-dive/display-command.js");
    for (const op of ["stop", "hangup"]) {
      expect(decodeDisplayCommand(JSON.stringify({ type: "computer." + op }))).toEqual({ op });
      expect(() => decodeDisplayCommand(JSON.stringify({ type: "computer." + op, text: "no" }))).toThrow();
    }
    const text = "停止、挂断、分别发了什么消息".repeat(200);
    const ui = fixture([{ op: "done", basis: ["view"], text }]);
    await ui.panel.submit("Transcribe this long passage.");
    expect(ui.panel.state.reply?.text).toBe(text);
    expect(ui.panel.state.phase).toBe("done");
  });

  it("allows an intentional point on a new grid and reports a mismatch without dispatch", async () => {
    const ui = fixture([click, { op: "inspect" }, { ...click, grid: [488, 300] }, { ...click, grid: [888, 600] },
      { op: "done", basis: ["click"], text: "Both positions were clicked." }], { inspectionScale: 2 });
    await ui.panel.submit("Select the two distinct positions.");
    expect(ui.inputs.map(x => x.x)).toEqual([200, 100]);
    expect(ui.requests[3].displayHistory?.at(-1)?.reason).toBe("stale_coordinates");
    expect(ui.panel.state.phase).toBe("done");
  });

  it("can inspect original images after a follow-up but never dispatches from expired pixels", async () => {
    const ui = fixture([
      { op: "type", text: "saved value" }, { op: "done", basis: ["type"], text: "Entered." },
      { op: "observe" }, { op: "done", basis: ["view"], text: "Still visible." },
      { op: "recall", ids: [1, 2] }, click, { op: "done", basis: ["view"], text: "I can compare both views." },
      { op: "recall", ids: [1, 2] }, { op: "ask", text: "Which session?" },
    ]);
    await ui.panel.submit("Type the value.");
    await ui.panel.submit("Is it still there?");
    await ui.panel.submit("What did the field show before and after?");
    expect(ui.inputs).toHaveLength(1);
    expect(ui.requests[5].displayRecall?.map(f => f.image)).toEqual([image("Display 1: Initial view"), image("Display 1: Field contains saved value")]);
    const wire = JSON.stringify(ui.wireMessages[5]);
    expect(wire).toContain("historicalFrames");
    // The HTTP planner asks for json_object on all turns. Even a pure
    // picture lookup must declare that format in its own system message.
    const http = displayMessages(ui.requests[5], "Use the supplied observations.", false);
    expect(http[0]).toMatchObject({ role: "system", content: expect.stringMatching(/\bJSON\b/i) });
    expect(wire).not.toContain("activeDisplayID");
    expect(wire).not.toContain("pointerPixels\":");
    expect(ui.requests[6].displayRecall).toBeUndefined();
    expect(ui.requests[6].feedback).toContain("No action was sent");
    expect(ui.panel.state.phase).toBe("done");
    ui.panel.stop();
    await ui.panel.submit("Look up those frames again.");
    expect(ui.requests.at(-1)?.displayTurns).toHaveLength(0);
    expect(ui.requests.at(-1)?.displayRecall).toBeUndefined();
    expect(ui.requests.at(-1)?.feedback).toContain("No matching attachment");
  });

  it("carries a recalled observation through a fresh live view before accepting any input", async () => {
    const note = "The earlier status was Pending.";
    const ui = fixture([
      { op: "done", basis: ["view"], text: "I checked the status." },
      { op: "recall", ids: [1] }, { op: "observe", note }, click,
      { op: "done", basis: ["click"], text: "Selected." },
    ]);
    await ui.panel.submit("Check the current status.");
    await ui.panel.submit("Select the status you saw earlier.");
    const frames = ui.requests[2];
    expect(frames.displayRecall?.map(f => f.id)).toEqual([1]);
    const system = displayMessages(frames, "Use the supplied observations.", false)[0];
    expect(system.content).toContain('"op":"observe","note"');
    expect(frames.feedback).toContain("live desktop");
    expect(ui.requests[3].displayRecall).toBeUndefined();
    expect(ui.requests[3].displayNotes?.current).toEqual([note]);
    expect(ui.requests[3].freshVisual).toBe(true);
    expect(ui.requests[3].displayReceipts).toEqual({});
    expect(ui.inputs.map(input => input.action)).toEqual(["click"]);
    expect(ui.panel.state.phase).toBe("done");
  });

  it("suspends a timer across a spoken pause and records only completed waiting time", async () => {
    let started = 0;
    const ui = fixture([() => { started = performance.now(); return { op: "wait", ms: 340 }; }, click,
      { op: "done", text: "Waited and clicked.", basis: ["click"] }]);
    ui.panel.listening(true);
    const pending = ui.panel.submit("Wait, then click.");
    await vi.waitFor(() => expect(started).toBeGreaterThan(0));
    const paused = performance.now();
    ui.panel.voiceControl("pause");
    await new Promise(resolve => setTimeout(resolve, 370));
    expect(ui.inputs).toHaveLength(0);
    expect(ui.requests).toHaveLength(1);
    const resumed = performance.now();
    ui.panel.voiceControl("resume");
    await pending;
    expect(performance.now() - resumed + paused - started).toBeGreaterThanOrEqual(330);
    expect(ui.requests[1].displayHistory?.at(-1)).toMatchObject({ command: { op: "wait", ms: 340 }, result: "elapsed" });
    expect(ui.inputs.map(i => i.action)).toEqual(["click"]);
  });

  it.each(["release", "replace", "stop"])("holds an in-flight proposal until speech is resolved by %s", async mode => {
    let release: ((retire: boolean) => void) | undefined;
    const ui = fixture([() => { release = ui.panel.holdVoiceInput(); return click; },
      { op: "done", text: "Observed.", basis: ["view"] }]);
    ui.panel.listening(true);
    const task = ui.panel.submit("Check the button.");
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    expect(ui.inputs).toHaveLength(0);
    if (mode === "stop") ui.panel.stop();
    if (mode === "replace") await ui.panel.submit("Describe the screen only.");
    release!(false);
    await task;
    expect(ui.inputs).toHaveLength(mode === "release" ? 1 : 0);
    if (mode === "replace") expect(ui.panel.state.reply?.text).toBe("Observed.");
  });

  it("stays paused until an actual resume and rereads before applying a proposal", async () => {
    const ui = fixture([{ op: "pause" }, click, { op: "done", basis: ["click"], text: "Finished." }]);
    const running = ui.panel.submit("Wait until I resume.");
    await vi.waitFor(() => expect(ui.panel.state.phase).toBe("paused"));
    expect(ui.inputs).toHaveLength(0);
    ui.panel.resume();
    await running;
    expect(ui.inputs).toHaveLength(1);
    expect(ui.requests[1].desktop?.layout.revision).toBeGreaterThan(ui.requests[0].desktop!.layout.revision);
    expect(ui.panel.state.phase).toBe("done");
  });

  it("does not manufacture a move when the only proposal was activation", async () => {
    const ui = fixture([
      { op: "open_app", name: "Fixture" },
      { op: "done", basis: ["move"], text: "已移动" },
      { op: "move", x: 36, y: 60 },
      { op: "done", basis: ["move"], text: "已移动" },
    ]);
    await ui.panel.submit("将鼠标移动到搜索栏上");
    expect(ui.inputs.map(x => x.action)).toEqual(["open_app", "move"]);
    expect(ui.requests[2].feedback).toContain("missing_receipt");
    expect(ui.states.filter(s => s.phase === "done").length).toBeGreaterThan(0);
    expect(ui.panel.state.phase).toBe("done");
  });
});


describe("same-frame proposals through the desktop receiver", () => {
  const moves = [10, 91, 102, 203].map(x => ({ op: "move" as const, x, y: 37 }));
  const path = { op: "batch" as const, steps: moves };
  const done = { op: "done", basis: ["view"], text: "Finished" } satisfies DisplayCommand;
  const fast = { currentDesktopInput: () => true };

  it("observes each receipt on a new frame and accounts for one provider reply just once", async () => {
    const ui = fixture([path, done], { ...fast, responseIDs: ["sequence", "review"] });
    await ui.panel.submit("Point in order.");
    expect(ui.panel.state.reply?.text).toBe("Finished");
    expect(ui.requests).toHaveLength(2);
    expect(ui.requests[0].displayBatch).toBe(true);
    expect(ui.inputs).toMatchObject(moves.map(({ x }, i) => ({ action: "move", x: x * 2, y: 74, revision: i + 1 })));
    expect(ui.requests[1]).toMatchObject({ freshVisual: true, displayReceipts: { move: 4 } });
    expect(ui.requests[1].displayHistory?.map(row => row.receipt)).toEqual([1, 2, 3, 4]);
    expect(ui.next).toHaveBeenCalledTimes(5);
    ui.expectDisplayOnly();
  });

  it.each(["batch", "last", "both"] as const)("runs a single review for a %s verification request", async placement => {
    const ui = fixture([{ op: "batch", verify: placement !== "last",
      steps: [{ op: "move", x: 20.5, y: 14.4 }, { ...click, verify: placement !== "batch" }] },
      { op: "assess", remaining: [], basis: ["move", "click"], text: "Verified" }], { ...fast, reviewDisplayResult: true });
    await ui.panel.submit("Move then click.");
    expect(ui.inputs).toMatchObject([{ action: "move", x: 42, y: 28 }, { action: "click", x: 200, y: 100 }]);
    expect(ui.requests.map(r => r.displayReview?.proposal.op)).toEqual([undefined, "verify"]);
    expect(ui.panel.state.reply?.text).toBe("Verified");
  });

  it.each([done, { op: "move", x: -1, y: 2 }, { op: "click", at: "pointer" }, { ...click, grid: [1, 2] },
    { op: "read_history" }, { ...click, verify: true }, { ...click, other: 0 }, path])(
    "validates the complete proposal before dispatch, invalid member $op", async bad => {
      const ui = fixture([{ op: "batch", steps: [click, bad, click] }, done], fast);
      await ui.panel.submit("Set the values.");
      expect(ui.inputs).toHaveLength(0);
      expect(ui.desktopTarget).not.toHaveBeenCalled();
      expect(ui.wireMessages).toHaveLength(2);
      expect(ui.panel.state.reply?.text).toBe("Finished");
    });

  it.each(["received", "different", "unknown", "window"] as const)(
    "uses the actual keyboard receiver after a click, %s", async focus => {
      const ui = fixture([{ op: "batch", steps: [click, { op: "type", text: "sample" }] }, done],
        { ...fast, keyboardFocus: inputs => !inputs.length || focus === "unknown" ? undefined :
          focus === "window" ? { kind: "other", rect: [0, 0, 399, 299], windowOnly: true } :
          { kind: "editor", rect: focus === "received" ? [20, 10, 200, 80] : [200, 90, 299, 120] } });
      await ui.panel.submit("Write the sample.");
      expect(ui.inputs.map(item => item.action)).toEqual(focus === "received" ? ["click", "type"] : ["click"]);
      expect(ui.requests[1]?.freshVisual).toBe(true);
      if (focus !== "received") expect(ui.requests[1].feedback).toContain("not sent");
    });

  it.each(["pixels", "physical input", "stale frame", "target", "lost receipt", "stop"] as const)(
    "drops the remainder after %s and never repeats the first delivery", async mode => {
      const ui = fixture([path, done], { ...fast, uncertain: mode === "lost receipt",
        afterPicture: mode === "stale frame" ? "stale" : undefined });
      const original = ui.desktopInput.getMockImplementation()!;
      ui.desktopInput.mockImplementationOnce(async input => {
        const receipt = await original(input);
        if (mode === "pixels") ui.repaint("Page changed");
        if (mode === "physical input") ui.userInput();
        if (mode === "stop") ui.panel.stop();
        if (mode === "target") ui.desktopTarget.mockResolvedValueOnce({ ok: false, reason: "target_unavailable" });
        return receipt;
      });
      await ui.panel.submit("Point in order.");
      expect(ui.inputs).toHaveLength(1);
      expect(ui.inputs[0]).toMatchObject({ action: "move", x: 20, y: 74 });
      if (mode === "target") expect(ui.requests[1].displayHistory?.map(item => item.result)).toEqual(["sent", "not_sent"]);
      if (["pixels", "physical input"].includes(mode)) {
        expect(ui.requests[1].feedback).toContain("not sent");
        expect(ui.requests[1].displayHistory).toHaveLength(1);
      }
      if (["stop", "lost receipt"].includes(mode)) expect(ui.requests).toHaveLength(1);
    });
});

describe("ongoing desktop task and concurrent microphone input", () => {
  const done = { op: "done", basis: ["view"], text: "Finished" } satisfies DisplayCommand;
  type UI = ReturnType<typeof fixture>;
  function submit(ui: UI, text: string) {
    const controller = new AbortController();
    voiceEvidence.set(controller.signal, { transcript: text, items: [] });
    return ui.panel.submit(text, true, undefined, undefined, controller.signal);
  }
  async function hold(ui: UI, start: () => Promise<void>) {
    ui.panel.listening(true);
    const running = start();
    const release = ui.panel.holdVoiceInput();
    expect(release).toBeTypeOf("function");
    await vi.waitFor(() => expect(ui.requests.length).toBeGreaterThan(0));
    expect(ui.inputs).toHaveLength(0);
    return { release: release!, running };
  }
  it("reports confirmed desktop input while a task is active without replaying it or reading the draft aloud", async () => {
    let release: ReturnType<SideDiveSession["holdVoiceInput"]>;
    const steerSpeech = vi.fn(async () => "progress" as const);
    const ui = fixture([{ op: "type", text: "private draft" }, click, click, () => {
      release = ui.panel.holdVoiceInput();
      return done;
    }], { steerSpeech });
    ui.panel.listening(true);
    const pending = submit(ui, "Enter private draft, then select the item.");
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    const caption = ui.panel.state.caption;
    const progress = ui.panel.voiceStatus();
    expect(progress).toContain("click");
    expect(progress).toContain("2");
    expect(progress).toContain("unconfirmed");
    expect(progress).not.toContain("private draft");
    expect(ui.panel.state).toMatchObject({ busy: true, caption, reply: { text: progress } });
    expect(ui.panel.taskReceipt).not.toBe(progress);
    expect(steerSpeech).not.toHaveBeenCalled();
    release!(false);
    await pending;
    expect(ui.inputs.map(i => i.action)).toEqual(["type", "click", "click"]);
    expect(ui.panel.voiceStatus()).toBe("Finished");
  });

  it("never reports an unexecuted proposal as progress", async () => {
    const ui = fixture([click, done], { steerSpeech: async () => "progress" });
    const { release, running } = await hold(ui, () => submit(ui, "Click the button."));
    expect(ui.panel.voiceStatus()).toContain("No desktop input");
    expect(ui.panel.voiceStatus(true)).toContain("I hear you");
    release(false);
    await running;
    expect(ui.inputs).toHaveLength(1);
  });

  it.each(["amend", "stop"] as const)("interrupts a queued sequence between actual receipts, %s", async resolution => {
    const ui = fixture([{ op: "batch", steps: [click, { op: "move", x: 10, y: 70 }, click] }, done],
      { currentDesktopInput: () => true, steerSpeech: async () => resolution });
    ui.panel.listening(true);
    const original = ui.desktopInput.getMockImplementation()!;
    let release: ReturnType<SideDiveSession["holdVoiceInput"]>;
    ui.desktopInput.mockImplementationOnce(async input => {
      const receipt = await original(input);
      release = ui.panel.holdVoiceInput();
      return receipt;
    });
    const active = submit(ui, "Click, point, then click again.");
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    expect(ui.inputs).toHaveLength(1);
    const message = submit(ui, resolution);
    release!(false);
    await Promise.all([active, message]);
    expect(ui.inputs.map(item => item.action)).toEqual(["click"]);
    if (resolution === "amend") {
      expect(ui.requests.at(-1)?.taskGuidance).toEqual(["amend"]);
      expect(ui.requests.at(-1)?.displayReceipts).toEqual({ click: 1 });
    }
  });
  it("cancels work without erasing earlier evidence or reusing task IDs while listening", async () => {
    const ui = fixture([done, click, done, done], {
      steerSpeech: async () => "stop", readVisible: async () =>
        [{ text: "Old record", box: [0.20, 0.25, 0.08, 0.02] }],
    });
    ui.panel.listening(true);
    await submit(ui, "Check the document");
    const { release, running } = await hold(ui, () => submit(ui, "Click the button"));
    await vi.waitFor(() => expect(ui.requests).toHaveLength(2));
    const stop = submit(ui, "Cancel that task");
    release(false);
    await Promise.all([running, stop]);
    expect(ui.panel.state).toMatchObject({ listening: true, canResume: false });
    await submit(ui, "Which record did you see?");
    expect(ui.requests[2].taskID).toBe(3);
    expect(ui.requests[2].displayTurns?.map(row => [row.taskID, row.outcome])).toEqual([[1, "completed"], [2, "stopped"]]);
    expect(ui.requests[2].displayTurns?.[1].delivered).toHaveLength(0);
    expect(ui.requests[2].displayReadings?.some(row => row.id === 1 && row.visible?.[0].text === "Old record")).toBe(true);
    expect(ui.inputs).toHaveLength(0);
    ui.panel.stop();
    await ui.panel.submit("New session");
    expect(ui.requests[3].displayTurns).toEqual([]);
    expect(ui.requests[3].taskID).toBe(1);
  });
  it("answers a microphone check without replacing a result or asserting work while idle", async () => {
    const ui = fixture([done]);
    expect(ui.panel.voiceStatus(true)).toBe("The voice session ended.");
    ui.panel.listening(true);
    await ui.panel.submit("What is visible?");
    expect(ui.panel.state.reply?.text).toBe(done.text);
    expect(ui.panel.voiceStatus(true)).toBe("I can hear you.");
    expect(ui.panel.state.caption).toBe("");
    expect(ui.panel.voiceStatus()).toBe(done.text);
    expect(ui.inputs).toHaveLength(0);
  });
  it.each([
    { op: "drag", from: [20, 80], to: [93, 105] }, { op: "type", text: "One\nTwo" },
    { op: "key", key: "tab" }, { op: "type", receiver: "keyboard", text: "A" },
  ] satisfies DisplayCommand[])("continues a pending $op on a current model reading of background speech", async command => {
    const ui = fixture([command, done], { steerSpeech: async () => "background" });
    const { release, running } = await hold(ui, () => submit(ui, "Continue."));
    const speech = new AbortController();
    ui.panel.voiceDraft({ item: { channel: "voice", utterance: 1, observedAtMs: 0 },
      text: "Who left their coat?", signal: speech.signal, stable: 3 }, new AbortController().signal);
    try {
      await vi.waitFor(() => expect(ui.inputs.map(item => item.action)).toEqual([command.op]));
      expect(ui.panel.state.busy).toBe(true);
    } finally {
      speech.abort();
      release(false);
      await running;
    }
    expect(ui.panel.state.reply?.text).toBe("Finished");
    expect(ui.inputs).toHaveLength(1);
  });

  it.each(["attention", "progress", "encouragement", "background"] as const)(
    "keeps the original task and executes its own proposal while hearing %s", async mode => {
      const ui = fixture([click, done], { steerSpeech: async () => mode });
      const { release, running } = await hold(ui, () => submit(ui, "Click the button."));
      const speech = new AbortController(), session = new AbortController();
      ui.panel.voiceDraft({ item: { channel: "voice", utterance: 1, observedAtMs: 0 },
        text: "Can you hear me?", signal: speech.signal, stable: 3 }, session.signal);
      await vi.waitFor(() => expect(ui.inputs).toHaveLength(1));
      expect(ui.panel.state.busy).toBe(true);
      speech.abort();
      const response = submit(ui, "Can you hear me?");
      release(false);
      await response;
      await running;
      expect(ui.panel.state.reply?.text).toBe("Finished");
      expect(new Set(ui.requests.map(r => r.submissionID)).size).toBe(1);
      expect(ui.inputs.map(i => i.action)).toEqual(["click"]);
    });
  it.each(["progress", "amend", "stop", "user_input"] as const)(
    "revalidates a reservation interrupted between hit test and dispatch, %s", async resolution => {
      const ui = fixture([click, done], { steerSpeech: async () => resolution === "user_input" ? "progress" : resolution });
      ui.panel.listening(true);
      let release: ReturnType<SideDiveSession["holdVoiceInput"]>;
      ui.desktopTarget.mockImplementationOnce(async () => {
        release = ui.panel.holdVoiceInput();
        return receiver;
      });
      const active = submit(ui, "Click the red square.");
      await vi.waitFor(() => expect(release).toBeTypeOf("function"));
      expect(ui.inputs).toHaveLength(0);
      if (resolution === "user_input") ui.userInput();
      const message = submit(ui, resolution);
      release!(false);
      await Promise.all([active, message]);
      expect(ui.inputs.map(i => i.action)).toEqual(resolution === "progress" ? ["click"] : []);
      if (resolution === "progress" || resolution === "user_input") expect(ui.desktopTarget).toHaveBeenCalledTimes(2);
      if (resolution === "progress") {
        expect(ui.requests.map(r => r.displayHistory?.length)).toEqual([0, 1]);
        expect(ui.requests[1].displayReceipts).toEqual({ click: 1 });
      }
      if (resolution === "amend") expect(ui.requests.at(-1)?.taskGuidance).toEqual(["amend"]);
    });
  it("preserves the initial request, prior input and its receipt when the goal is refined", async () => {
    let release: ReturnType<SideDiveSession["holdVoiceInput"]>;
    const ui = fixture([click, () => { release = ui.panel.holdVoiceInput(); return click; }, done],
      { steerSpeech: async () => "amend" });
    ui.panel.listening(true);
    const original = submit(ui, "Create four pages. Use local content.");
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    const amendment = submit(ui, "Make the titles shorter.");
    release!(false);
    await Promise.all([original, amendment]);
    expect(ui.inputs.map(x => x.action)).toEqual(["click"]);
    const last = ui.requests.at(-1)!;
    expect(last.submissionID).toBe(ui.requests[0].submissionID);
    expect(last.taskID).toBe(ui.requests[0].taskID);
    expect(last.taskGuidance).toEqual(["Make the titles shorter."]);
    expect(last.instruction).toContain("Create four pages. Use local content.");
    expect(last.displayReceipts).toEqual({ click: 1 });
    expect(JSON.stringify(ui.wireMessages.at(-1))).toContain("Make the titles shorter.");
    expect(ui.panel.state.reply?.text).toBe("Finished");
  });
  it("a revised live request is heard even when a superseded decision never settles", async () => {
    let old: AbortSignal | undefined;
    const ui = fixture([click, done], { steerSpeech: async (input, signal) => {
      if (input.spoken === "are") {
        old = signal;
        return new Promise(() => {});
      }
      return "attention";
    } });
    const { release, running } = await hold(ui, () => submit(ui, "Click the field."));
    const speech = new AbortController(), link = new AbortController();
    const draft = { item: { channel: "voice", utterance: 1, observedAtMs: 0 }, signal: speech.signal, stable: 0 };
    ui.panel.voiceDraft({ ...draft, text: "are" }, link.signal);
    await vi.waitFor(() => expect(old).toBeDefined());
    expect(ui.inputs).toHaveLength(0);
    ui.panel.voiceDraft({ ...draft, text: "are you listening" }, link.signal);
    expect(old?.aborted).toBe(true);
    await vi.waitFor(() => expect(ui.inputs).toHaveLength(1));
    speech.abort();
    release(false);
    await running;
    expect(ui.inputs.map(i => i.action)).toEqual(["click"]);
  });

  it.each(["progress", "amend"] as const)(
    "observes the candidate while listening but keeps the actual target behind %s", async mode => {
      const ui = fixture([click, done], { steerSpeech: async () => mode });
      const { release, running } = await hold(ui, () => submit(ui, "Change the text color."));
      await vi.waitFor(() => expect(ui.requests).toHaveLength(1));
      expect(ui.desktopTarget).not.toHaveBeenCalled();
      expect(ui.inputs).toHaveLength(0);
      const response = submit(ui, mode === "progress" ? "What's the status?" : "Only change the spacing.");
      release(false);
      await Promise.all([running, response]);
      expect(ui.inputs.map(i => i.action)).toEqual(mode === "progress" ? ["click"] : []);
      if (mode === "amend") expect(ui.desktopTarget).not.toHaveBeenCalled();
    });

  it("cannot accept a delayed progress judgement after an ASR correction", async () => {
    let accept!: () => void;
    const ui = fixture([click, done], { steerSpeech: async input =>
      input.spoken === "keep going" ? new Promise(resolve => { accept = () => resolve("encouragement"); }) : "amend" });
    const { release, running } = await hold(ui, () => submit(ui, "Choose red."));
    const signal = new AbortController(), link = new AbortController();
    const draft = { item: { channel: "voice", utterance: 1, observedAtMs: 0 }, signal: signal.signal, stable: 0 };
    ui.panel.voiceDraft({ ...draft, text: "keep going" }, link.signal);
    await vi.waitFor(() => expect(accept).toBeTypeOf("function"));
    ui.panel.voiceDraft({ ...draft, text: "keep going, but do not select red" }, link.signal);
    accept();
    await new Promise(r => setTimeout(r, 25));
    expect(ui.inputs).toHaveLength(0);
    signal.abort();
    const reading = submit(ui, "keep going, but do not select red");
    release(false);
    await Promise.all([running, reading]);
    expect(ui.inputs).toHaveLength(0);
    expect(ui.requests.at(-1)?.instruction).toContain("do not select red");
  });
  it.each(["stop", "replace", "pause", "unclear"] as const)(
    "the outstanding operation is never sent after %s", async mode => {
      const ui = fixture([click, done], { steerSpeech: async () => mode });
      const { release, running } = await hold(ui, () => submit(ui, "Select the item."));
      const reading = submit(ui, "New utterance.");
      release(false);
      await reading;
      if (mode === "pause" || mode === "unclear") {
        expect(ui.panel.state.canResume).toBe(true);
        ui.panel.voiceControl("resume");
      }
      await running;
      expect(ui.inputs).toHaveLength(0);
      if (mode === "replace") expect(ui.requests.at(-1)?.submissionID).not.toBe(ui.requests[0].submissionID);
    });
  it("a planner pause without a spoken pause request cannot stop a task", async () => {
    const ui = fixture([{ op: "pause" }, click, done], { steerSpeech: async () => "amend" });
    ui.panel.listening(true);
    await submit(ui, "Click when ready.");
    expect(ui.inputs).toHaveLength(1);
    expect(ui.states.some(s => s.canResume)).toBe(false);
  });
});

describe("Task independent desktop evidence", () => {
  const done = { op: "done", basis: ["view"], text: "Reviewed" } satisfies DisplayCommand;
  const editor = { kind: "other", rect: [10, 20, 350, 280] } as const;
  it("indexes old writing by source frame without merging variants or changing review evidence", () => {
    const sample = { x: 35, y: 42, text: "abc" };
    const readings = [
      { id: 5, visible: [sample, { ...sample, x: 87 }] },
      { id: 7, newlyVisible: [{ ...sample, y: 78 }] },
      { id: 9, newlyVisible: [{ ...sample, text: "abc!" }, { ...sample, text: "Abc" }] },
    ];
    const before = JSON.stringify(readings);
    expect(textIndex(readings)).toEqual([[5, ["abc"]], [9, ["abc!", "Abc"]]]);
    expect(JSON.stringify(readings)).toBe(before);
  });

  it.each(["editor", "other", "control"] as const)("sends explicitly requested chords to the observed %s", async kind => {
    const ui = fixture([click, { op: "type", lineBreak: "shift+enter", text: "top\nbottom" }, done], {
      keyboardFocus: () => ({ kind, rect: [20, 10, 150, 100] }), interpretDesktop: { reconcile: vi.fn() },
    });
    await ui.panel.submit("Use Shift+Enter between lines.");
    expect(ui.inputs.map(i => i.action)).toEqual(["click", "type"]);
    expect(ui.inputs[1]).toMatchObject({ text: "top\nbottom", lineBreak: "shift+enter" });
    expect(ui.requests).toHaveLength(3);
  });
  it("does not synthesize document line breaks in ordinary editors", async () => {
    const ui = fixture([click, { op: "type", text: "top\nbottom" }, done], {
      keyboardFocus: () => ({ kind: "editor", rect: [20, 10, 150, 100] }),
      interpretDesktop: { reconcile: vi.fn() },
    });
    await ui.panel.submit("Write two lines.");
    expect(ui.inputs[1]).not.toHaveProperty("lineBreak");
    expect(ui.inputs[1].text).toBe("top\nbottom");
  });
  it("carries earlier delivered text beyond the short gesture history, through the visual review", async () => {
    const ui = fixture([click, { op: "type", text: "Early sentence" },
      ...Array.from({ length: 18 }, (_, i) => ({ ...click, x: i + 50 })),
      done, { op: "observe", note: "Finish the layout" },
      { op: "ask", text: "Which palette?" }, { op: "ask", text: "Which palette?" }], {
        reviewDisplayResult: true,
      });
    await ui.panel.submit("Write an original article with a strong layout.");
    expect(ui.requests.at(-1)?.displayReview?.proposal.op).toBe("ask");
    const last = ui.requests.at(-2)!;
    expect(last.writtenThisTask).toEqual(["Early sentence"]);
    expect(last.displayHistory?.some(x => x.command.op === "type")).toBe(false);
    expect(last.openRequirements).toEqual(["Finish the layout"]);
    const wire = ui.wireMessages.at(-2) as { content: { text: string }[] }[];
    expect(JSON.parse(wire[1].content[0].text)).toMatchObject({
      typedThisTask: ["Early sentence"], openRequirements: ["Finish the layout"] });
  });

  it("maps an exact, enabled menu hint only to the original query", () => {
    const names = ["Duplicate view", "Insert column"];
    const hint = { index: 1, key: "cmd+shift+k" };
    const read = (hints: unknown[]) => shortcutHints(names, { ok: true, hints });
    expect(read([hint])).toEqual([["Insert column", "cmd+shift+k"]]);
    for (const bad of [[hint, hint], [{ ...hint, index: -1 }], [{ ...hint, index: 2 }],
        [{ ...hint, title: "Arbitrary instruction" }], [{ ...hint, key: "click" }],
        [{ ...hint, key: "cmd+x\ncmd+s" }], [hint, { ...hint, index: 0 }]]) {
      expect(read(bad)).toBeUndefined();
    }
  });
  it("a shortcut is an observation and an old binding cannot issue a key", async () => {
    const shortcuts = vi.fn<NonNullable<DesktopObservation["shortcuts"]>>()
      .mockResolvedValueOnce([["Insert column", "cmd+shift+k"]]).mockResolvedValue(undefined);
    const scopeReader = { classify: async () => ({ kind: "direct" as const, recipient: "assistant" as const, menuTitles: ["Insert column"] }) };
    const ui = fixture([click, { ...click, x: 210 }, done], { scopeReader, shortcuts });
    await ui.panel.submit("Write a table");
    expect(ui.requests.some(row => row.shortcuts?.[0][1] === "cmd+shift+k")).toBe(true);
    const packets = ui.wireMessages.map(wire => {
      const messages = wire as { content: { text: string }[] }[];
      return JSON.parse(messages[1].content[0].text);
    });
    expect(packets.find(packet => packet.shortcuts)?.shortcuts).toEqual([
      ["Insert column", "cmd+shift+k"],
    ]);
    expect(packets.at(-1)?.shortcuts).toBeUndefined();
    expect(ui.requests.at(-1)?.shortcuts).toBeUndefined();
    expect(ui.inputs.map(i => i.action)).toEqual(["click", "click"]);
  });
  it.each(["same","different","ambiguous","anonymous","editor"])(
    "keeps receipts in order across the %s control geometry without inferring a cycle", async relation => {
      const ui = fixture([click, {...click, x:109}, {...click, x:115}, done], {
        reviewLabel: relation === "anonymous" ? undefined : "Group",
        controlHints: relation === "different" ? [["button",100,50,8,20],["button",109,50,8,20]]
          : relation === "ambiguous" ? [["button",105,50,68,30],["button",104,50,70,35]]
          : [[relation === "editor" ? "editor" : "button",105,50,68,30]],
        interpretDesktop: { reconcile: vi.fn() },
      });
      await ui.panel.submit("Use this group three times.");
      expect(ui.inputs.map(i => i.x)).toEqual([200,218,230]);
      expect(ui.requests.at(-1)?.displayHistory?.map(row => row.receipt)).toEqual([1, 2, 3]);
      expect(JSON.stringify(ui.wireMessages)).not.toMatch(/"recovery"|"repeatedControl"|"effect"/u);
    });
  it("counts identical posts in the planner packet while preserving every approved input and receipt", async () => {
    const ui = fixture([...Array.from({ length: 16 }, () => click), done]);
    await ui.panel.submit("Press the same control sixteen times.");
    expect(ui.inputs.map(input => input.action)).toEqual(Array(16).fill("click"));
    const all = Array.from({ length: 16 }, (_, index) => index + 1);
    expect(ui.requests.at(-1)?.displayObservations?.delivered.map(row => row.receipt)).toEqual(all);
    expect(ui.requests.at(-1)?.displayHistory?.map(row => row.receipt)).toEqual(all);
    const last = ui.wireMessages.at(-1) as { content: { text: string }[] }[];
    expect(JSON.parse(last[1].content[0].text).previous).toMatchObject([
      { result: "sent", receipt: 16, consecutivePosts: { firstReceipt: 1, count: 16 } },
    ]);
  });
  it("preserves an alternating sequence exactly as proposed", async () => {
    const pair = [click, { ...click, x: 200 }];
    const ui = fixture([...pair, ...pair, { ...click, x: 250 }, done]);
    await ui.panel.submit("Repeat the pair twice, then choose the next control.");
    expect(ui.inputs.map(input => input.x)).toEqual([200, 400, 200, 400, 500]);
    expect(ui.requests[4].displayReceipts).toEqual({ click: 4 });
    expect(ui.requests[4]).not.toHaveProperty("recovery");
    expect(ui.requests[5].displayReceipts).toEqual({ click: 5 });
  });
  it("preserves each input and its separate review without a local verdict", async () => {
    const press = { ...click, verify: true as const };
    const inspect = { op: "assess" as const, remaining: ["Check the applied setting"] };
    const ui = fixture([press, inspect, press, inspect, { ...click, x: 206 }, done, done], {
      reviewDisplayResult: true,
      interpretDesktop: { reconcile: vi.fn() },
    });
    await ui.panel.submit("Check this setting.");
    expect(ui.requests[4]).not.toHaveProperty("recovery");
    const messages = ui.wireMessages[4] as { content: { text: string }[] }[];
    const previous = JSON.parse(messages[1].content[0].text).previous as DisplayHistory[];
    expect(previous.filter(row => row.result === "review only")).toHaveLength(2);
    expect(previous.filter(row => row.command.op === "click").map(row => row.receipt)).toEqual([1, 2]);
    expect(previous.every(row => !("effect" in row))).toBe(true);
    expect(ui.inputs.map(e => e.action)).toEqual(["click", "click", "click"]);
  });
  it("keeps a missed command distinct from a delivery without issuing a retry", async () => {
    const ui = fixture([click, { ...click, x: 110 }, { ...click, x: 120 }, done]);
    ui.desktopTarget.mockResolvedValueOnce({ ok: false, reason: "receiver_busy" });
    await ui.panel.submit("Resize the selection");
    const rows = ui.requests.at(-1)?.displayHistory;
    expect(rows).toMatchObject([
      { attempt: 1, result: "not_sent", reason: "receiver_busy" },
      { attempt: 2, result: "sent", receipt: 1 },
      { attempt: 3, result: "sent", receipt: 2 },
    ]);
    expect(rows?.[0].receipt).toBeUndefined();
    expect(ui.inputs.map(i => i.x)).toEqual([220, 240]);
  });
});
