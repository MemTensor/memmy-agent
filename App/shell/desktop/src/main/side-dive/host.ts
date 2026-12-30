import { NativeSession } from "./native-session.js";
import { MemorySession } from "./memory-session.js";
import type { MemoryDebug } from "./memory-debug.js";
import { evidencePicture } from "./evidence-picture.js";
import {
  app,
  globalShortcut,
  ipcMain,
  nativeImage,
  powerMonitor,
  screen,
  systemPreferences,
  Tray,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
} from "electron";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { existsSync } from "node:fs";
import {
  desktopSpeechAvailability,
  NATIVE_REALTIME_PROTOCOL,
  type EmployeeWorkstationConfig,
} from "../model-platform/profile.js";
import { SIDE_DIVE_IPC, type SideDivePermissions, type SideDivePreferences, type SideDiveSettings } from "@memmy/desktop-interface";
import { employeeLocalOwnerKey, type EmployeeLocalOwner } from "../employee-local-owner.js";
import type { NativeControlsService } from "../native-controls-service.js";
import { DesktopSpeechService, type DesktopSpeechServiceOptions } from "../speech-session.js";
import { defaults, settingsPatch } from "./contract.js";
import { SideDivePreferencesStore } from "./preferences.js";
import { UnsentInstruction, type RecoveryAction } from "./unsent.js";
import { LiveWindows } from "./windows.js";
import { FinishedMarks } from "./finished-marks.js";
import { CloudMicrophone } from "./cloud-microphone.js";
import { LiveVoice } from "./voice.js";
import { RealtimeToolModel } from "./realtime.js";
import { displayPlanner } from "./display-planner.js";
import { createPanelInference } from "./panel-inference.js";
import { managedDuplexVoice, managedModel, sideDiveDuplexVoice, sideDiveModel } from "./managed-model.js";
import { desktopInterpretation } from "./voice-interpretation.js";
import { createScopeReader } from "./task-brief.js";
import { voiceSteering } from "./voice-steering.js";
import { voiceNavigator } from "./voice-navigation.js";
import { openSideDiveDuplex } from "./duplex-voice.js";
import { displayPort } from "./display-input.js";
import { desktopVision } from "./desktop-vision.js";
import { checkDesktop } from "./desktop-check.js";
import { CanvasBook } from "./canvas.js";
import { CanvasWindows } from "./canvas-windows.js";
import { SideDiveSession } from "./session.js";
import type { PanelOptions } from "./panel-session.js";
import { WindowWatch, type WatchEvent } from "./watch.js";
import { sideDiveDiagnostic, sideDiveErrorFields } from "./diagnostics.js";
import { interpretVoice } from "./voice-disposition.js";
import { createDevSideDiveRecording, type DevSideDiveRecording } from "./dev-recording.js";
import { loadMacMenuBarIcon } from "../menu-bar-tray.js";

type Options = Pick<PanelOptions, "readControlPermissions" | "manageControlPermissions"> & {
  memory?(): PanelOptions["memory"];
  nativeWriteback?(): import("./memory.js").MemoryWriter | undefined;
  realtimeMemory?(): import("./realtime-memory.js").RealtimeMemoryPort | undefined;
  userData: string;
  binary: string;
  hostWindow?(): string | undefined;
  captureChanged?(status: SideDivePermissions["captureStatus"]): void;
  controls: NativeControlsService;
  speech: DesktopSpeechServiceOptions;
  usesCloudSpeech?(): boolean;
  owner(): EmployeeLocalOwner | null;
  config(employee: EmployeeLocalOwner): EmployeeWorkstationConfig | null;
  trusted(event: IpcMainInvokeEvent): boolean;
  language(): string;
  /** Employee login generation. Both even and odd generations are valid. */
  revision(): number;
};
function realtimeJPEG(uri: string) {
  const frame = nativeImage.createFromDataURL(uri);
  if (frame.isEmpty()) return;
  for (const quality of [70, 50, 35, 20]) {
    const bytes = frame.toJPEG(quality);
    if (bytes.length <= 192000) return bytes.toString("base64");
  }
}
function gridPixels(uri: string) {
  const frame = nativeImage.createFromDataURL(uri);
  if (frame.isEmpty()) return;
  const { width, height } = frame.getSize();
  return { width, height, bgra: frame.toBitmap({ scaleFactor: 1 }) };
}
const voiceKey = "Command+D";

export class SideDiveHost {
  private pictureUnavailable = false;
  private publishedCapture?: SideDivePermissions["captureStatus"];
  private publishCapture() {
    // The open/retry path publishes its result once the read has settled.
    if (this.opening || this.disposed) return;
    const status = this.captureStatus;
    if (status === this.publishedCapture) return;
    this.publishedCapture = status;
    this.o.captureChanged?.(status);
  }
  get captureStatus() {
    if (this.pictureUnavailable || this.watch?.captureUnavailable) return "unavailable" as const;
    if (this.windows && this.watch && !this.opening) return this.desktop?.captureStatus;
  }
  runtimePermissions() {
    const reader = this.watch;
    return reader?.permissions().then(grants => reader === this.watch ? grants : undefined);
  }
  private account?: string;
  private scope?: string;
  private store?: SideDivePreferencesStore;
  private settings: SideDivePreferences = { ...defaults };
  private hotkey = "";
  private voiceKey = false;
  private editorVisible = false;
  private voiceOrb = false;
  // Only an explicit close of a working microphone can set this one-use
  // preference. It never leaves the current employee's in-memory session.
  private nextVoice?: { mode: "voice" | "voiceWithEditor"; loginGeneration: number };
  private disposed = false;
  private watch?: WindowWatch;
  private windows?: LiveWindows;
  private finished?: FinishedMarks;
  private canvases?: CanvasWindows;
  private book?: { loginGeneration: number; en: boolean; data: CanvasBook };
  private runner?: SideDiveSession;
  private voice?: LiveVoice;
  private warmVoice?: () => void;
  private invalidateDuplexPicture?: () => void;
  private desktop?: ReturnType<typeof desktopVision>;
  private developerRecording?: { feed: WindowWatch; recording: DevSideDiveRecording };
  private readonly recordingStops = new Map<WindowWatch, Promise<void>>();
  private recordingTray?: Tray;
  private speech: DesktopSpeechService;
  private watchdog?: NodeJS.Timeout;
  private version = 0;
  private opening?: Promise<void>;
  private memorySession?: MemorySession;
  private memoryDebug?: MemoryDebug;
  private draftText = "";
  private menuOpen = false;
  private composing = false;
  private unsent = new UnsentInstruction();
  private get editorBlocked() {
    return this.menuOpen || this.composing;
  }
  private blockEditor(kind: "menuOpen" | "composing", value: boolean) {
    const wasPaused = this.editorBlocked;
    if (value) this.windows?.forgetDragFocus();
    this[kind] = value;
    const paused = this.editorBlocked;
    if (wasPaused !== paused) this.runner?.menu(paused);
  }

  constructor(private o: Options) {
    this.speech = new DesktopSpeechService(o.speech);
    this.speech.onSessionInvalidated(() => { this.nextVoice = undefined; });
    ipcMain.handle(SIDE_DIVE_IPC.status, (event) => {
      this.authorize(event);
      return this.status();
    });
    ipcMain.handle(SIDE_DIVE_IPC.configure, (event, patch: unknown) => {
      this.authorize(event);
      this.configure(patch);
      return this.status();
    });
    ipcMain.handle(SIDE_DIVE_IPC.open, (event, hint: unknown) => {
      this.authorize(event);
      return this.open().then(() => {
        if (hint === "first-use") this.windows?.signal("input-hint");
      });
    });
    ipcMain.on("side-dive:panel", this.panel);
    ipcMain.on("side-dive:pcm", this.pcm);
    ipcMain.on("side-dive:erase", this.erase);
    ipcMain.on("side-dive:close-reply", this.closeReply);
    ipcMain.on("side-dive:overlay-rendered", this.overlayRendered);
    ipcMain.on("side-dive:hit", this.hit);
    powerMonitor.on("lock-screen", this.hide);
    powerMonitor.on("suspend", this.hide);
  }

  private authorize(event: IpcMainInvokeEvent) {
    if (this.disposed || !this.o.trusted(event)) throw Error("SideDive is unavailable");
    this.sync();
  }

  private identity() {
    const employee = this.o.owner();
    if (!employee) return;
    const config = this.o.config(employee);
    const agent =
      config?.agents.find((a) => a.isDefault) ?? config?.agents.find((a) => a.isMain) ?? config?.agents[0];
    if (!config?.modelProxy.baseUrl || !agent) return;
    const key = employeeLocalOwnerKey(employee);
    const engine = agent.runtimeEngine ?? config.runtimeEngine;
    const model = managedModel(config);
    const duplexVoice = managedDuplexVoice(config);
    return { employee, config, agent, engine, key, model, duplexVoice,
      scope: JSON.stringify([key, agent.id, engine, config.modelProxy.baseUrl, config.modelProxy.chatPathTemplate,
        model === null, model?.id, model?.model, model?.protocol, duplexVoice?.id, duplexVoice?.apiModelId]) };
  }
  sync() {
    if (this.disposed) return;
    const id = this.identity();
    if (this.scope !== id?.scope) {
      this.reset();
      if (!id) return;
      this.scope = id.scope;
      this.account = id.key;
      this.store = new SideDivePreferencesStore(this.o.userData, id.key);
      this.settings = this.store.read();
      // Native voice has no planner prompt. Don't apply hidden preferences
      // to typed requests alone when restoring an older Codex profile.
      if (id.config.transport && id.model?.protocol === NATIVE_REALTIME_PROTOCOL) {
        this.settings.instructions = defaults.instructions;
      }
      if (id.model?.realtime || id.duplexVoice) {
        this.settings.connection = "realtime";
        // Memmy selects the voice transport by model. The panel still owns
        // the user's decision to start listening and the OS permission check.
        if (id.config.transport) this.settings.realtimeAudio = true;
        this.settings.thinkingEnabled = false;
      } else delete this.settings.realtimeAudio;
      if (id.model !== null) this.register(this.settings.shortcut);
    }
    if (id) {
      this.speech.setIdentity(id.key);
      this.speech.updateConfig(id.config);
    }
  }
  reset() {
    this.hide();
    this.speech.setIdentity(null);
    this.account = this.scope = undefined;
    this.store = undefined;
    this.settings = { ...defaults };
    if (this.hotkey) globalShortcut.unregister(this.hotkey);
    this.hotkey = "";
  }
  private status(): SideDiveSettings {
    const identity = this.identity();
    const model = identity?.model;
    return {
      preferences: { ...this.settings }, shortcutAvailable: !!this.hotkey, open: !!this.windows,
      ...(this.store ? {} : { accountUnavailable: true }),
      ...(model === null ? { model: null } : model ? { model: { name: model.name, realtime: model.realtime || !!identity?.duplexVoice } } :
        identity?.duplexVoice ? { model: { name: identity.duplexVoice.name, realtime: true } } : {}),
    };
  }
  private register(value: string) {
    if (value === this.hotkey) return true;
    if (value) {
      const scope = this.scope;
      try {
        if (
          globalShortcut.isRegistered(value) ||
          !globalShortcut.register(value, () => {
            if (this.disposed || this.scope !== scope || this.hotkey !== value) return;
            // The launcher key on a live orb is the same as pressing the orb.
            // A hidden editor alone is not proof of an active microphone.
            if (!this.opening && this.voiceOrb && !this.editorVisible && !this.editorBlocked &&
                !this.draftText && this.canvases?.hasOpenCanvas() === false &&
                this.voiceAllowed() && this.windows?.expandVoice()) return;
            if (!this.opening && this.editorVisible && !this.editorBlocked && this.runner?.canHintClose() &&
                this.windows?.hintClose()) return;
            if (!this.opening && this.watch && this.windows?.recallAfterDrag(this.watch, () =>
              this.hotkey === value && this.editorVisible && !this.editorBlocked && !this.draftText &&
              this.canvases?.hasOpenCanvas() === false)) return;
            if (this.windows || this.opening) this.minimize();
            else void this.open().catch(() => undefined);
          })
        )
          return false;
      } catch {
        return false;
      }
    }
    if (this.hotkey) globalShortcut.unregister(this.hotkey);
    this.hotkey = value;
    return true;
  }
  private configure(raw: unknown) {
    if (!this.store) throw Error("Sign in to Memmy to use SideDive");
    const id = this.identity();
    if (id?.model === null) throw Error("Assigned model unavailable");
    const patch = settingsPatch.safeParse(raw);
    if (!patch.success) throw Error("Invalid SideDive preference");
    if ("cloudMicSensitivity" in patch.data && !this.o.usesCloudSpeech?.())
      throw Error("SideDive preference unavailable for this model");
    if (id?.config.transport && ("realtimeAudio" in patch.data ||
        (id.model?.protocol === NATIVE_REALTIME_PROTOCOL && "instructions" in patch.data)))
      throw Error("SideDive preference unavailable for this model");
    const next = { ...this.settings, ...patch.data };
    if (patch.data.realtimeAudio && next.connection !== "realtime")
      throw Error("Realtime audio unavailable");
    if (next.connection !== "realtime") delete next.realtimeAudio;
    else next.thinkingEnabled = false;
    const prior = this.hotkey;
    // A user-configured launcher always takes priority over the optional inspector.
    const changingShortcut = patch.data.shortcut !== undefined && next.shortcut !== prior;
    if (changingShortcut) {
      this.memoryDebug?.unbind();
      if (!this.register(next.shortcut)) {
        this.memoryDebug?.bind();
        throw Error("Keyboard shortcut unavailable");
      }
    }
    try {
      // Save only the edited fields for Memmy. Derived settings must not
      // overwrite a previously saved instruction or microphone preference.
      this.store.save(id?.config.transport ? { ...this.store.read(), ...patch.data } : next);
    } catch {
      this.register(prior);
      throw Error("Could not save SideDive preferences");
    } finally {
      if (changingShortcut) this.memoryDebug?.bind();
    }
    // Changing the microphone transport starts a new session. Action
    // preferences are read on each turn without interrupting delivery.
    if (next.realtimeAudio !== this.settings.realtimeAudio) this.minimize(false);
    this.settings = next;
    if (patch.data.position) this.windows?.snap(next.position);
  }
  private voiceAllowed() {
    try {
      const id = this.identity();
      return process.platform === "darwin" && !!this.o.speech.getTicket() &&
        ((this.settings.realtimeAudio && (!!id?.duplexVoice || id?.model?.protocol === NATIVE_REALTIME_PROTOCOL)) ||
          desktopSpeechAvailability(id?.config.systemModels?.asr_model_id).state === "live") &&
        systemPreferences.getMediaAccessStatus("microphone") === "granted";
    } catch {
      return false;
    }
  }
  private async open() {
    if (this.disposed) return;
    if (this.opening) return this.opening;
    if (this.windows) {
      const { windows, watch, desktop, runner } = this;
      // An explicit retry after a live outage must read the screen again.
      // Never interrupt a task, a review or a voice stream to run the test.
      const idle = () => this.windows === windows && this.watch === watch && !!runner &&
        !runner.state.busy && !runner.state.listening && !runner.state.partial &&
        !runner.state.canResume && runner.state.reviewId == null;
      if (this.captureStatus !== "verified" && watch && desktop && idle()) {
        const retry = checkDesktop(watch, desktop, idle).then(result => {
          if (result === "unavailable" && idle()) desktop.markUnavailable();
          if (result !== "verified" || !idle()) throw Error("Desktop recheck failed");
        });
        this.opening = retry;
        try { await retry; }
        finally {
          if (this.opening === retry) this.opening = undefined;
          this.publishCapture();
        }
      }
      if (this.windows === windows) windows.focus();
      if (this.captureStatus === "unavailable") throw Error("Desktop unavailable");
      return;
    }
    const generation = ++this.version;
    const opening = this.start(generation);
    this.opening = opening;
    try {
      await opening;
    } catch (error) {
      sideDiveDiagnostic("panel.open_failed", { generation, ...sideDiveErrorFields(error) });
      if (generation === this.version) this.memorySession?.openFailed();
      if (generation === this.version) this.hide();
      throw Error("SideDive could not start");
    } finally {
      if (this.opening === opening) this.opening = undefined;
      this.publishCapture();
    }
  }
  private async start(generation: number) {
    const { o } = this;
    const id = this.identity(),
      store = this.store;
    const loginGeneration = o.revision();
    if (!store || !id || id.model === null || id.scope !== this.scope)
      throw Error("No active employee session");
    const current = () =>
      !this.disposed &&
      this.version === generation &&
      this.scope === id.scope &&
      o.revision() === loginGeneration &&
      this.identity()?.scope === id.scope;
    if (!existsSync(o.binary) || !current()) throw Error("Desktop operation unavailable");
    const access = { config: id.config, agentId: id.agent.id, tickets: o.speech, current };
    const { chat, realtime, native } = sideDiveModel(access);
    const realtimeMemory = native?.negotiate ? o.realtimeMemory?.() : undefined;
    if (native?.negotiate && !realtimeMemory) throw Error("SideDive realtime memory unavailable");
    const memory = native ? undefined : o.memory?.();
    memory?.preload();
    const duplex = this.settings.realtimeAudio ? sideDiveDuplexVoice(access) : undefined;
    const session = randomUUID();
    const recall = this.memorySession = realtimeMemory && new MemorySession(realtimeMemory, o.userData, session);
    sideDiveDiagnostic("panel.open", { generation, panelSession: session, realtime: !!realtime || !!native, native: !!native, duplex: !!duplex,
      microphone: this.settings.realtimeAudio === true });
    const next = this.nextVoice;
    let prepared = false;
    if (next?.loginGeneration === loginGeneration && !this.draftText && this.voiceAllowed()) {
      // Reuse the employee check during ordinary window startup. A slow
      // refresh must never turn on a microphone later in a text conversation.
      void (async () => { prepared = await o.speech.refreshTicket(false); })().catch(() => {});
    }
    const en = !o.language().toLowerCase().startsWith("zh");
    const feed = (this.watch = new WindowWatch(o.binary, (name) => {
      if (this.version !== generation) return;
      this.event(name);
      // The helper retires its per-display streams when the layout changes.
      // Wait for that clip to finish, then record the still-visible panel again.
      if (name === "displays" && feed.devRecordingEnabled && this.windows)
        this.recordVisiblePanel(feed, this.windows, current, en, session);
    }, o.hostWindow, true, native ? () => this.canvases?.visibleWindowIds() ?? [] : undefined));
    if (recall) feed.appTrace = (stage, reason, metrics) => {
      if (stage === "app_directory") recall.port.trace?.({ stage, reason, metrics, diskOnly: true });
      else recall.visual(stage, reason, metrics);
    };
    feed.start();
    const front = feed.active();
    const desktop = this.desktop = desktopVision(feed, current, () => {
      const point = screen.getCursorScreenPoint();
      return [point.x, point.y];
    });
    const check = await checkDesktop(feed, desktop, current);
    if (!current() || check === "cancelled") throw Error("Desktop check cancelled");
    this.pictureUnavailable = check === "unavailable";
    if (check !== "verified") throw Error("Desktop " + check);
    const windows = (this.windows = new LiveWindows(
      this.settings.position, en, this.hide, current, (open) => this.blockEditor("menuOpen", open),
      () => { if (current()) this.canvases?.checkFocus(); },
      () => { if (current()) this.stop(); },
      feed.devRecordingEnabled, !!recall,
      recall && ((stage, reason, metrics) => recall.visual(stage, reason, metrics)),
    ));
    if (recall) recall.port.feedback = event => {
      if (current()) windows.feedback(event);
    };
    feed.modelPointer = sample => { if (current()) windows.modelPointer(sample); };
    if (feed.devRecordingEnabled) windows.observeVisibility(() => {
      if (!current()) return;
      if (windows.isVisible()) this.recordVisiblePanel(feed, windows, current, en, session);
      else void this.finishDeveloperRecording(feed);
    });
    const finished = (this.finished = new FinishedMarks({
      current,
      display: ([x, y, w, h]) => screen.getDisplayMatching({
        x: Math.round(x),
        y: Math.round(y),
        width: Math.max(1, Math.ceil(w)),
        height: Math.max(1, Math.ceil(h)),
      }).id,
      inspect: (owners) => feed.markSurfaces(owners, windows.overlayIds()),
      draw: marks => windows.draw(marks),
    }));
    const transport = realtime ? { ...realtime, current, jpeg: realtimeJPEG,
      evidenceSheet: (frames: readonly string[]) => evidencePicture(nativeImage, frames) } : undefined;
    const media = native && new NativeSession(native, desktop.sample, undefined, recall?.port, o.nativeWriteback?.());
    const models = createPanelInference({
      current, preferences: () => this.settings, voiceAllowed: () => this.voiceAllowed(),
      duplexVoice: !!duplex,
      employee: async () => current() ? chat : undefined, realtime: transport,
      planner: displayPlanner,
      resetHistory: () => {
        this.unsent.clear();
        windows.signal("reset-history");
      },
    });
    const warmVoice = this.warmVoice = models.warmVoice;
    if (!this.book || this.book.loginGeneration !== loginGeneration || this.book.en !== en)
      this.book = { loginGeneration, en, data: new CanvasBook(en) };
    const canvases = (this.canvases = new CanvasWindows({
      en,
      current,
      book: this.book.data,
      inspect: owners => feed.markSurfaces(owners, windows.overlayIds()),
      panelFocused: () => windows.focused(),
      connect: models.connect,
      referenceModel: transport ? () => new RealtimeToolModel({ ...transport, purpose: "canvas" }) : undefined,
      settings: models.modelPreferences,
      interrupt: () => this.runner?.interruptCanvas(),
    }));
    const runner = (this.runner = new SideDiveSession({
      memory,
      canvases,
      readControlPermissions: o.readControlPermissions,
      manageControlPermissions: o.manageControlPermissions,
      submitted: chat?.submitted,
      speechChat: chat && !duplex
        ? () => current() && this.voiceAllowed() && !this.editorBlocked && !this.draftText ? chat : undefined
        : undefined,
      reviewDisplayResult: !media,
      interpretDesktop: transport?.protocol === "qwen-omni-realtime" ? desktopInterpretation(transport) : undefined,
      scopeReader: transport?.protocol === "qwen-omni-realtime" ? createScopeReader(transport) : undefined,
      steerSpeech: duplex?.protocol === "qwen-omni-realtime" ? voiceSteering({
        ...duplex, current: () => current() && this.voiceAllowed() && !this.editorBlocked,
      }) : undefined,
      chooseNavigation: duplex?.protocol === "qwen-omni-realtime" ? voiceNavigator({
        ...duplex, current: () => current() && this.voiceAllowed() && !this.editorBlocked,
      }) : undefined,
      display: displayPort({
        current, feed, controls: o.controls, owner: { ...id.employee, sessionId: session },
        next: desktop.next, followForeground: desktop.followForeground,
        speed: () => this.settings.speed,
        avoidEditor: bounds => windows.avoidEditor(bounds),
        pointerScope: (input, send) => windows.pointerScope(input, send),
        beforeInput: () => windows.prepareDesktopInput(this.editorBlocked || !!this.draftText),
      }),
      yieldDragFocus: (pid, window) => !this.editorBlocked && !this.draftText && windows.yieldDragFocus(pid, window),
      en,
      feed,
      current,
      preferences: () => this.settings,
      historyStore: store,
      changed: (s) => {
        // The native voice connection binds its video grid before negotiation.
        // Retain that live capture during setup, even before the first task.
        desktop.executing(s.busy || (!!media && s.listening));
        models.setListening(s.listening);
        if (current() && (s.listening || s.partial)) this.unsent.clear();
        windows.update(s);
      },
      restoreUnsent: (text, action?: RecoveryAction) => {
        if (!current() || this.draftText || this.editorBlocked || !text) return;
        const offer = this.unsent.fail(text, action);
        if (offer) windows.restoreUnsent(text, offer);
      },
      finished,
      draw: (m) => finished.show(m),
      desktopReply: text => current() && windows.desktopReply(text),
      pointer: () => {
        const p = screen?.getCursorScreenPoint?.();
        return p && [p.x, p.y];
      },
      decodePicture: gridPixels,
      ...models.ports,
      ...(media && {
        nativeSession: media,
        plan: media.plan.bind(media),
        endReview: () => { media.retire(); models.ports.endReview?.(); },
        // A model-issued stop can end a task while the microphone is
        // still authorized. Retire the turn and let LiveVoice own mute,
        // hangup and disposal, including any replacement handshake.
        endModel: () => { media.retire(); models.ports.endModel?.(); },
      }),
      prepareRealtime: source => {
        models.ports.prepareRealtime?.(source);
        // Starting the local display stream can take longer than the
        // audio turn. Prime it on actual speech, never stream these pixels
        // to the router or reuse this observation to authorize input.
        if (source === "voice" && current() && this.voiceAllowed() && !this.editorBlocked)
          void desktop.sample().catch(() => {});
      },
      captureHangup: () => current() ? this.voice?.captureHangup() : undefined,
    }));
    void models.prepare();
    this.voice = new LiveVoice(this.speech, runner, () => windows.signal("silence"),
      () => models.openVoice(runner, "microphone"), () => models.openVoice(runner, "transcript"),
      media && !duplex && this.settings.realtimeAudio
        ? (signal, failed) => media.openVoice(runner, signal, failed, paused =>
            current() && runner.state.listening && this.voiceAllowed() && (!this.editorBlocked || !!paused),
            () => this.voice?.discardUnfinishedSpeech(true))
        : duplex && ((signal, failed) => openSideDiveDuplex({
        connection: duplex, feed, runner, signal, failed, jpeg: realtimeJPEG,
        desktop: desktop.sample,
        evidence: item => {
          const active = this.developerRecording;
          if (active?.feed === feed && current() && windows.isVisible()) active.recording.speech(item);
        },
        interpret: (transcript, cancel, preceding) => interpretVoice({
          ...duplex, current: () => current() && runner.state.listening && this.voiceAllowed() &&
            !this.editorBlocked && !signal.aborted && !cancel.aborted,
        }, transcript, runner.state.phase, AbortSignal.any([cancel, signal]), preceding),
        current: () => current() && runner.state.listening && this.voiceAllowed() && !this.editorBlocked,
        watchInvalidation: invalidate => {
          this.invalidateDuplexPicture = invalidate;
          return () => { if (this.invalidateDuplexPicture === invalidate) this.invalidateDuplexPicture = undefined; };
        },
      })), (pcm, at) => {
        const active = this.developerRecording;
        if (active?.feed !== feed || !current() || !windows.isVisible()) return;
        active.recording.audio(pcm, at);
      }, this.o.usesCloudSpeech?.()
        ? new CloudMicrophone(() => this.settings.cloudMicSensitivity ?? "standard")
        : undefined);
    this.watchdog = setInterval(() => {
      if (!current()) {
        this.hide();
        return;
      }
      this.publishCapture();
      void runner.checkMarks();
    }, 750);
    this.watchdog.unref?.();
    // Sample the original front application before a focusable launcher
    // becomes visible, including on a cold helper launch.
    await front;
    if (!current()) {
      if (this.version === generation) this.hide();
      return;
    }
    await windows.open(runner.state, this.draftText);
    if (!current()) {
      if (this.version === generation) this.hide();
      return;
    }
    this.recordVisiblePanel(feed, windows, current, en, session);
    if (recall) {
      // Never block opening the panel on diagnostics. The panel may close during import.
      void import("./memory-debug.js").then(({ MemoryDebug }) => {
        if (!current() || this.memorySession !== recall) return;
        this.memoryDebug = new MemoryDebug(recall, current);
        this.memoryDebug.bind();
      }).catch(() => recall.port.trace?.({ stage: "debug_module_failed", diskOnly: true }));
    }
    if (!prepared || !next || this.nextVoice !== next || this.draftText || this.editorBlocked ||
        !this.voiceAllowed() || !windows.offerVoice(next.mode)) this.nextVoice = undefined;
    else warmVoice();
    if (!globalShortcut.isRegistered(voiceKey))
      this.voiceKey = globalShortcut.register(voiceKey, () => windows.signal("toggle-voice"));
  }
  private recordVisiblePanel(feed: WindowWatch, windows: LiveWindows, current: () => boolean, en: boolean, panelSession: string) {
    if (!feed.devRecordingEnabled || this.developerRecording || !current() || !windows.isVisible()) return;
    const finishing = this.recordingStops.get(feed);
    if (finishing) {
      void finishing.then(() => this.recordVisiblePanel(feed, windows, current, en, panelSession));
      return;
    }
    const recording = createDevSideDiveRecording(feed);
    if (!recording) return;
    this.developerRecording = { feed, recording };
    sideDiveDiagnostic("recording.panel_link", { panelSession }, recording.sessionID);
    void recording.start().then(result => {
      if (this.developerRecording?.recording !== recording || !current() || !windows.isVisible() || !result.ok) return;
      const icon = loadMacMenuBarIcon(process.resourcesPath, join(app.getAppPath(), "build"));
      if (!icon) return;
      this.recordingTray = new Tray(icon);
      this.recordingTray.setTitle(en ? "REC" : "录制");
      this.recordingTray.setToolTip(en ? "Recording screen locally and microphone while listening" :
        "正在本机录屏，聆听期间同步保存麦克风声音");
      sideDiveDiagnostic("recording.panel_active", { panelSession, displayCount: result.displayCount }, recording.sessionID);
    }).catch(error => sideDiveDiagnostic("recording.panel_status_error", sideDiveErrorFields(error)));
  }
  private finishDeveloperRecording(feed?: WindowWatch) {
    if (!feed) return;
    const active = this.developerRecording;
    if (active?.feed !== feed) return this.recordingStops.get(feed);
    this.developerRecording = undefined;
    this.recordingTray?.destroy();
    this.recordingTray = undefined;
    const finishing = active.recording.stop().then(() => undefined)
      .catch(error => sideDiveDiagnostic("recording.panel_stop_error", sideDiveErrorFields(error)))
      .finally(() => { this.recordingStops.delete(feed); });
    this.recordingStops.set(feed, finishing);
    return finishing;
  }
  stopDeveloperRecordingForExit(): Promise<void> | undefined {
    void this.finishDeveloperRecording(this.watch);
    if (this.recordingStops.size) return Promise.all(this.recordingStops.values()).then(() => undefined);
  }
  private event(name: WatchEvent) {
    if (name === "active" || name === "input" || name === "displays") this.windows?.forgetDragFocus();
    if (name === "active" || name === "displays" || (name === "frame" && this.watch?.change?.invalidated))
      this.invalidateDuplexPicture?.();
    if (name === "locked" || name === "lost") {
      if (name === "lost") this.pictureUnavailable = true;
      this.hide();
      return;
    }
    if (name === "motion" || name === "input" || name === "key" || name === "stop" || name === "displays") {
      this.windows?.releasePanelForUser?.();
      this.windows?.clearModelPointer?.();
    }
    if (name === "recording-interrupted") {
      void this.finishDeveloperRecording(this.watch);
      return;
    }
    if (name === "work-area") {
      this.windows?.workAreaChanged();
      this.memorySession?.visual("display_change", "work_area", {});
      return;
    }
    if (name === "displays") {
      this.memorySession?.visual("display_change", "reconfigured", {});
      void this.finishDeveloperRecording(this.watch);
      this.desktop?.reset();
      this.runner?.displaysChanged();
      this.windows?.reconfigureDisplays();
      return;
    }
    if (name === "stop") {
      this.stop();
      return;
    }
    if (name === "active") {
      this.canvases?.takeover();
      void this.finished?.refresh(true);
      this.runner?.targetChanged();
      return;
    }
    if (name === "frame") {
      this.runner?.frameChanged(this.watch?.change);
      return;
    }
    if (name === "key" || name === "input") {
      const focused = this.windows?.focused();
      this.windows?.stopKeyInput(focused ? undefined : this.watch?.input);
      if (focused && name === "key") return;
      if (!focused) this.canvases?.takeover(true);
    }
    if ((name === "motion" || name === "input") && this.runner?.state.reviewId == null) this.desktop?.followPointer();
    this.runner?.input(name, this.watch?.input);
  }
  private stop(taskOnly = false) {
    sideDiveDiagnostic("panel.stop", { taskOnly, listening: this.runner?.state.listening,
      busy: this.runner?.state.busy, phase: this.runner?.state.phase });
    this.nextVoice = undefined;
    this.windows?.forgetDragFocus();
    if (this.memorySession) this.windows?.feedback({ stage: "cancel" });
    const keepListening = taskOnly && this.runner?.state.listening && this.voiceAllowed();
    if (!keepListening) this.voice?.end();
    // Stop retires the model (including an in-progress handshake).
    // Create the replacement listener only after its predecessor is gone.
    this.runner?.stop(keepListening ? "task" : "session");
    if (keepListening) this.voice?.cancelTurn();
    if (!this.runner?.state.listening) this.desktop?.reset();
  }
  // Only an explicit minimize retains an unsent draft. Never write it to
  // disk or carry it across login changes, lock or app quit.
  private minimize(returnFocus = true) {
    if (returnFocus) this.windows?.returnFocus();
    const draft = this.draftText,
      book = this.book, s = this.runner?.state;
    const remember = returnFocus && !this.opening && !this.editorBlocked && !draft && s?.listening &&
      !s.busy && !s.partial && !s.canResume && s.reviewId == null &&
      (s.phase === "ready" || s.phase === "done" || s.phase === "waiting") &&
      book?.loginGeneration === this.o.revision() && this.identity()?.scope === this.scope;
    const editor = this.editorVisible;
    this.hide();
    if (remember && book) this.nextVoice = {
      mode: editor ? "voiceWithEditor" : "voice", loginGeneration: book.loginGeneration,
    };
    this.draftText = draft;
    this.book = book;
  }
  hide = () => {
    this.memoryDebug?.close();
    this.memoryDebug = undefined;
    this.memorySession?.close();
    this.memorySession = undefined;
    const watch = this.watch;
    const finish = this.finishDeveloperRecording(watch);
    this.nextVoice = undefined;
    this.unsent.clear();
    this.editorVisible = this.voiceOrb = false;
    this.menuOpen = this.composing = false;
    this.draftText = "";
    this.version++;
    this.opening = undefined;
    clearInterval(this.watchdog);
    this.watchdog = undefined;
    if (this.voiceKey) globalShortcut.unregister(voiceKey);
    this.voiceKey = false;
    this.voice?.dispose();
    this.voice = undefined;
    this.warmVoice = undefined;
    this.runner?.close();
    this.runner = undefined;
    this.finished = undefined;
    this.canvases?.destroy();
    this.canvases = undefined;
    this.book = undefined;
    this.desktop?.reset();
    this.desktop = undefined;
    this.watch = undefined;
    if (finish) void finish.finally(() => watch?.dispose());
    else watch?.dispose();
    this.windows?.destroy();
    this.windows = undefined;
    this.publishCapture();
  };
  private panel = (e: IpcMainEvent, name: unknown, value: unknown) => {
    const w = this.windows,
      runner = this.runner,
      voice = this.voice;
    if (!w?.sender(e) || !runner || !voice) {
      if (name === "submit" || name === "listen") sideDiveDiagnostic("panel.input_blocked", {
        command: name, reason: "panel_unavailable",
      });
      return;
    }
    if (name === "memory-status-visible") return w.panelPainted(value);
    if (name === "control-settings" || name === "recheck-control") {
      if (typeof value === "number" && value === runner.state.controlPermissionId)
        void runner.controlPermissions(value, name === "control-settings");
      return;
    }
    if (name === "audio-settings" && value && typeof value === "object") {
      const flags = value as Record<string, unknown>;
      const flag = (key: string) => typeof flags[key] === "boolean" ? flags[key] : undefined;
      sideDiveDiagnostic("voice.capture.settings", {
        echoCancellation: flag("echoCancellation"), noiseSuppression: flag("noiseSuppression"),
        autoGainControl: flag("autoGainControl"), voiceIsolation: flag("voiceIsolation"),
      });
      return;
    }
    if ((name === "editor-visible" && value === false) || name === "draft" || name === "recall" ||
        name === "listen" || name === "submit" || name === "retry") w.forgetDragFocus();
    if (name === "editor-visible" && typeof value === "boolean") this.editorVisible = value;
    if (name === "voice-orb") this.voiceOrb = value === true && !this.editorVisible && runner.state.listening;
    if (this.editorVisible || name === "listen" || name === "mute" || name === "microphone") this.voiceOrb = false;
    if (name === "hide") return this.minimize();
    if (name === "stop") return this.stop(value === "task");
    if (name === "hit" && typeof value === "boolean") w.hit(value);
    if (name === "height" && typeof value === "number") w.adjust(value);
    if (name === "glass") w.glass(value);
    if (name === "drag" && Array.isArray(value) && (value.length === 2 || value.length === 3))
      w.move(value[0], value[1], value[2]);
    if (name === "snap") {
      if (this.memorySession) {
        w.snap("center");
        return;
      }
      try {
        this.configure({ position: w.snap() });
      } catch {
        w.snap(this.settings.position);
      }
    }
    if (name === "clear") {
      w.hideReply();
      this.finished?.clear();
      // Dismiss interrupts a live task. Clearing its visible annotations
      // must leave the task, microphone and draft alone.
      if (runner.state.hasMarks) {
        if (runner.state.busy) runner.remove();
        else runner.dismiss();
      }
      return;
    }
    if (name === "resume" && !this.editorBlocked && runner.state.canResume)
      runner.resume(() => voice.discardUnfinishedSpeech());
    if ((name === "decline" || (name === "approve" && !this.editorBlocked)) &&
        typeof value === "number")
      runner.answerReview(value, name === "approve");
    if (name === "draft" || name === "recall" || name === "composition" || name === "listen")
      this.unsent.clear();
    if (name === "composition" && value === true) {
      voice.compositionStarted?.();
      this.blockEditor("composing", true);
    }
    if (name === "composition" && this.composing && typeof value === "string") {
      // Publish the final value before releasing the IME barrier. Closing
      // a menu within a composition must not resume the underlying action.
      this.draftText = value;
      voice.draft(value);
      runner.draft(!!value.trim(), value);
      this.blockEditor("composing", false);
    }
    if ((name === "draft" || name === "recall") && typeof value === "string") {
      if (this.composing) {
        // Mute on actual typing, without using provisional text as a request.
        if (value.trim()) voice.draft(value);
        return;
      }
      // Browsing also pauses input, but must not overwrite the unsent draft
      // or preselect applications mentioned only in a previous instruction.
      if (name === "draft") this.draftText = value;
      voice.draft(value);
      runner.draft(!!value.trim(), name === "draft" ? value : "");
    }
    if (name === "mute") voice.end();
    if (name === "capture-status" && typeof value === "string" &&
        ["muted", "suspended", "stalled", "ended", "resumed"].includes(value)) {
      sideDiveDiagnostic("voice.capture.status", { state: value, listening: runner.state.listening });
      if (value !== "resumed") voice.captureInterrupted();
      return;
    }
    if (name === "microphone") {
      sideDiveDiagnostic("voice.capture.failure", { listening: runner.state.listening });
      voice.end("microphone");
    }
    const id = this.identity();
    if (!id || id.scope !== this.scope) {
      if (name === "submit" || name === "listen") sideDiveDiagnostic("panel.input_blocked", {
        command: name, reason: "employee_scope_changed",
      });
      this.hide();
      return;
    }
    if (name === "buffered-speech") return voice.bufferedSpeech();
    if (this.editorBlocked) {
      if (name === "submit" || name === "listen") sideDiveDiagnostic("panel.input_blocked", {
        command: name, reason: "editor_blocked",
      });
      if (name === "listen") w.signal("silence");
      return;
    }
    if (name === "listen") {
      const next = this.nextVoice;
      this.nextVoice = undefined;
      if (value === "reopen" && (!next || next.loginGeneration !== this.o.revision() || this.draftText ||
          !this.voiceAllowed() || !w.canOpenVoice())) return w.signal("silence");
      this.warmVoice?.();
      void voice.start(id.agent.id);
    }
    if (name === "submit" && typeof value === "string" && value.trim()) {
      sideDiveDiagnostic("panel.input_received", { command: "submit", generation: this.version });
      this.draftText = "";
      this.unsent.begin(value);
      voice.typed(value);
    }
    if (name === "retry") {
      const s = runner.state;
      const eligible = !this.draftText && s.phase === "error" && !s.busy && !s.canResume &&
        !s.listening && !s.partial && s.reviewId == null && w.canRetry();
      const text = this.unsent.retry(value, eligible);
      if (!text) return;
      // One explicit click starts one fresh submission with the original text.
      // A subsequent failure requires a new, independently verified offer.
      this.unsent.begin(text);
      voice.typed(text);
    }
  };
  private pcm = (e: IpcMainEvent, data: unknown, lastBuffered?: unknown, capturedAt?: unknown) => {
    if (!this.windows?.sender(e)) return;
    const at = typeof capturedAt === "number" && Number.isSafeInteger(capturedAt) &&
      Math.abs(Date.now() - capturedAt) <= 15000 ? capturedAt : undefined;
    this.voice?.push(data, lastBuffered === true, at);
  };
  private closeReply = (e: IpcMainEvent, version: number, slot?: number | "expired", backdrop?: number) => {
    const windows = this.windows;
    const win = windows?.layerSender(e);
    if (!windows || !win) return;
    if (slot === undefined || slot === "expired") return windows.closeReply(version, win, slot === "expired");
    if (!windows.validMark(version, slot, win) ||
        (backdrop !== undefined && !windows.validMark(version, backdrop, win))) return;
    const removed = this.finished?.closeReply(slot, backdrop);
    if (removed) this.runner?.removeReplyMarks(removed);
  };
  private erase = (e: IpcMainEvent, version: number, index: number) => {
    const win = this.windows?.layerSender(e);
    if (!win || !this.windows?.validMark(version, index, win)) return;
    const live = this.finished?.erase(index);
    if (live != null) this.runner?.dismiss(live);
  };
  private hit = (e: IpcMainEvent, enabled: unknown) => {
    const w = this.windows?.layerSender(e);
    if (w && typeof enabled === "boolean") this.windows?.hit(enabled, w);
  };
  private overlayRendered = (e: IpcMainEvent, source: unknown, version: unknown, visible: unknown, geometry?: unknown) => {
    const recall = this.memorySession;
    this.windows?.overlayRendered(e, source, version, visible, recall && (kind => recall.overlay(kind)), geometry);
  };
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.reset();
    for (const channel of Object.values(SIDE_DIVE_IPC)) ipcMain.removeHandler(channel);
    ipcMain.removeListener("side-dive:panel", this.panel);
    ipcMain.removeListener("side-dive:pcm", this.pcm);
    ipcMain.removeListener("side-dive:erase", this.erase);
    ipcMain.removeListener("side-dive:close-reply", this.closeReply);
    ipcMain.removeListener("side-dive:overlay-rendered", this.overlayRendered);
    ipcMain.removeListener("side-dive:hit", this.hit);
    powerMonitor.removeListener("lock-screen", this.hide);
    powerMonitor.removeListener("suspend", this.hide);
    return this.stopDeveloperRecordingForExit();
  }
}
