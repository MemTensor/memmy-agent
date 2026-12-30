import { CaptureContinuity, type CaptureStatus } from "./side-dive-capture.js";
import { speechEnergy } from "../main/model-platform/voice-energy.js";
import { packetMs, unsentVoiceMs } from "../main/side-dive/voice-buffer.js";
import type { LauncherState } from "../main/side-dive/contract.js";
import { inputOffsets, type PanelLayout } from "../main/side-dive/panel-layout.js";
import type { RecoveryAction, RecoveryOffer } from "../main/side-dive/unsent.js";
import { DraftHistory, firstEditorLine } from "./side-dive-history.js";
import { setupMarks, setupPointer } from "./side-dive-marks.cjs";
const { ipcRenderer: ipc }: typeof import("electron") = require("electron");
const id = <T extends HTMLElement = HTMLElement>(name: string) => document.getElementById(name) as T;
const send = (command: string, value?: unknown) => ipc.send("side-dive:panel", command, value);
const labels = (en: boolean) =>
  en
    ? {
        approve: "Confirm",
        decline: "Cancel",
        mic: "Speak (⌘D)",
        micDraft: "Submit or clear the draft to speak",
        mute: "Mute the microphone",
        stop: "Stop (Esc twice)",
        stopKey: "Stop (⌘⇧.)",
        close: "Stop and hide composer",
        expandVoice: "Expand voice input",
        cancelVoice: "Cancel voice connection",
        resume: "Resume",
        controlSettings: "Manage permissions",
        retry: "Retry",
        edit: "Edit",
        editLabel: "Edit unsent instruction",
        clear: "Clear all annotations",
        compactClear: "Clear marks",
        clearHint: "Remove all on-screen annotations and keep the conversation",
        adjust: "Drag to reposition",
        listening: "Listening…",
        repeatSpeech: "Please repeat the full request",
        repeatWhilePaused: "Task paused. Repeat the last part or select Resume",
        starting: "Connecting…",
        placeholder: "Control computer",
        usage: "tokens this session",
      }
    : {
        approve: "确认",
        decline: "取消",
        mic: "语音输入 (⌘D)",
        micDraft: "发送或清空草稿后可使用语音",
        mute: "静音",
        stop: "停止（连按两次 Esc）",
        stopKey: "停止（⌘⇧.）",
        close: "停止并收起输入栏",
        expandVoice: "展开语音输入",
        cancelVoice: "取消语音连接",
        resume: "继续",
        controlSettings: "管理权限",
        retry: "重试",
        edit: "编辑",
        editLabel: "编辑未发送的指令",
        clear: "清除全部屏幕标注",
        compactClear: "清除全部标注",
        clearHint: "清除屏幕上的所有标注，保留对话记录",
        adjust: "拖动调整位置",
        listening: "正在听…",
        repeatSpeech: "请重新说一遍完整指令",
        repeatWhilePaused: "原任务已暂停，请重说刚才那句或点「继续」",
        starting: "连接中…",
        placeholder: "操控电脑",
        usage: "个 Token 已使用",
      };

function panel() {
  const launcher = id("launcher"),
    controls = id("controls"),
    bar = id("bar"),
    clear = id("clear"),
    draft = id<HTMLTextAreaElement>("draft"),
    answer = id("answer");
  const mic = id<HTMLButtonElement>("mic"),
    orb = id("orb"),
    caption = id("caption");
  const history = new DraftHistory();
  let bounds: PanelLayout = { position: "center", editorHeight: 160, maxHeight: 360 };
  let state: LauncherState | undefined;
  let composing = false, menuOpen = false, restoreEditor = false;
  let menuClosedAt = -1;
  let submitted = "";
  let offer: RecoveryOffer | undefined;
  function clearFailure() {
    submitted = "";
    offer = undefined;
  }
  function canRecover(action: RecoveryAction) {
    return offer?.action === action && !!submitted && !draft.value && !pending && !menuOpen && !composing &&
      state?.phase === "error" && !state.listening && !state.busy &&
      !state.canResume && state.reviewId == null && !state.partial;
  }
  let folded = false,
    pending = false,
    dragged = false,
    drag: { x: number; y: number; at: number } | undefined;
  let lastEsc = 0,
    session = 0,
    active: MediaStream | undefined,
    context: AudioContext | undefined,
    processor: AudioWorkletNode | undefined;
  let pointer = true,
    oldHeight = 0;
  const queued: { data: ArrayBuffer; at: number }[] = [];
  let bufferedSpeech = false;
  let captureCut = 0, editingSpeech = false;
  function cutCapture() {
    // Reject older packets still in the port queue. The producer will
    // start a clean packet without opening a new microphone.
    if (processor) processor.port.postMessage(++captureCut);
  }
  function publishDraft(command: "draft" | "recall" | "composition", text: string) {
    if (text.trim()) editingSpeech = true;
    else if (editingSpeech && !composing) {
      editingSpeech = false;
      cutCapture();
    }
    send(command, text);
  }
  function dropBuffered() {
    bufferedSpeech = false;
    queued.length = 0;
  }
  let recording = false, reopening = false, initial = true;
  let capture: CaptureContinuity | undefined;
  let recovering = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let restarts = 0;
  function releaseCapture() {
    clearTimeout(retry);
    capture?.close();
    capture = undefined;
    if (processor) {
      processor.port.onmessage = null;
      processor.disconnect();
      processor = undefined;
    }
    active?.getTracks().forEach((track) => track.stop());
    active = undefined;
    void context?.close().catch(() => undefined);
    context = undefined;
    mic.classList.remove("meter");
    launcher.style.setProperty("--level", "0");
  }
  function silence() {
    session++;
    pending = recording = folded = reopening = recovering = false;
    restarts = 0;
    dropBuffered();
    releaseCapture();
  }
  function button(name: string, label: string) {
    id(name).title = label;
    id(name).setAttribute("aria-label", label);
  }
  const warning = id("networkWarning");
  let lastSurface = "";
  const actionGap = 8;
  launcher.style.setProperty("--action-gap", actionGap + "px");
  function reserveAction() {
    const space = clear.hidden ? 0 : clear.getBoundingClientRect().width + actionGap;
    if (launcher.style.getPropertyValue("--action-space") !== space + "px")
      launcher.style.setProperty("--action-space", space + "px");
    return space;
  }
  function updateSurface() {
    const space = reserveAction();
    const statusWidth = answer.hidden || answer.classList.contains("progress") ? 0 : answer.getBoundingClientRect().width;
    const offsets = inputOffsets(
      bounds.position, window.innerWidth,
      bar.hidden ? statusWidth : controls.getBoundingClientRect().width,
      bar.hidden ? 0 : statusWidth, space,
    );
    // Keep the input and Stop fixed even if the warning is wider than the status.
    const warningShift = warning.hidden ? 0 : inputOffsets(bounds.position, window.innerWidth,
      bar.hidden ? statusWidth : controls.getBoundingClientRect().width, warning.getBoundingClientRect().width, space).caption;
    for (const [key, offset] of [["--surface-offset", offsets.input], ["--caption-offset", offsets.caption],
      ["--warning-offset", warningShift]] as const)
      if (launcher.style.getPropertyValue(key) !== offset + "px")
        launcher.style.setProperty(key, offset + "px");
    const boxes = [bar, answer, clear, warning].flatMap((el) => {
      if (el.hidden || el.classList.contains("progress")) return [0, 0, 0, 0];
      const r = el.getBoundingClientRect();
      return [Math.max(0, r.x), Math.max(0, r.y), r.width, r.height];
    });
    const key = boxes.join(",") + "@" + window.innerHeight;
    if (key === lastSurface) return;
    lastSurface = key;
    send("glass", boxes);
  }
  ipc.on("side-dive:glass", (_e, enabled: boolean) => launcher.classList.toggle("native", enabled === true));
  const layout = new ResizeObserver(updateSurface);
  for (const el of [launcher, controls, bar, answer, clear, warning]) layout.observe(el);
  window.addEventListener("resize", render);
  ipc.on("side-dive:layout", (_e, value: PanelLayout) => {
    if (!value || !["left", "center", "right"].includes(value.position)) return;
    if (!Number.isFinite(value.editorHeight) || !Number.isFinite(value.maxHeight)) return;
    bounds = value;
    render();
  });
  const closeButton = id("close");
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  let editorVisible: boolean | undefined;
  let voiceOrb = false;
  function clearCloseHint() {
    clearTimeout(closeTimer);
    closeTimer = undefined;
    closeButton.classList.remove("hint");
  }
  function canShowCloseHint() {
    return state?.busy && (state.phase === "thinking" || state.phase === "looking") &&
      editorVisible && !composing && !menuOpen && state.reviewId == null && !state.canResume;
  }
  ipc.on("side-dive:close-hint", () => {
    if (!canShowCloseHint()) return;
    clearCloseHint();
    // Restart the same pulse on another deliberate shortcut press.
    void closeButton.offsetWidth;
    closeButton.classList.add("hint");
    closeTimer = setTimeout(clearCloseHint, 1200);
  });
  const inputHint = id("inputHint");
  let hintTimer: ReturnType<typeof setTimeout> | undefined;
  function updateHeight() {
    const h = launcher.offsetHeight;
    if (h && h !== oldHeight) {
      oldHeight = h;
      send("height", h);
    }
  }
  function dismissInputHint() {
    if (inputHint.hidden) return;
    clearTimeout(hintTimer);
    inputHint.hidden = true;
    updateHeight();
  }
  // The editor takes focus automatically on launch. Only actual interaction
  // or a change away from the empty editor should retire the hint early.
  ipc.on("side-dive:input-hint", () => {
    if (hintTimer || !state) return;
    inputHint.hidden = false;
    hintTimer = setTimeout(dismissInputHint, 5000);
    render();
  });
  controls.addEventListener("pointerdown", dismissInputHint);
  draft.addEventListener("compositionstart", dismissInputHint);
  window.addEventListener("keydown", dismissInputHint);
  let lastStatus = "";
  function render() {
    if (!state) return;
    const l = labels(state.en);
    document.documentElement.lang = state.en ? "en" : "zh-CN";
    launcher.hidden = false;
    launcher.dataset.phase = state.phase;
    // Release buffered packets as soon as capture is admitted, but wait
    // for the remote session before showing the listening caption.
    const connecting = pending || (state.listening && state.connecting);
    const voice = folded && (state.listening || pending);
    bar.hidden = voice;
    orb.hidden = !voice;
    const visible = !voice && !pending;
    if (editorVisible !== visible) {
      editorVisible = visible;
      send("editor-visible", visible);
    }
    const liveOrb = voice && recording && state.listening && !pending;
    if (voiceOrb !== liveOrb) {
      voiceOrb = liveOrb;
      send("voice-orb", liveOrb);
    }
    if (closeTimer != null && !canShowCloseHint()) clearCloseHint();
    launcher.classList.toggle("voice", voice);
    mic.classList.toggle("live", state.listening);
    launcher.classList.toggle("running", state.busy);
    mic.setAttribute("aria-pressed", String(state.listening));
    mic.disabled = !!draft.value.trim() && !state.listening && !pending && !active;
    button("mic", connecting ? l.cancelVoice : state.listening ? l.mute : mic.disabled ? l.micDraft : l.mic);
    button("close", l.close);
    // Before capture starts, ⌘D cancels the request. Clicking the orb only expands it.
    button("orb", pending ? l.expandVoice : l.expandVoice + " (⌘D)");
    const stopLabel = recording && state.listening && !pending
      ? (state.en ? "Stop task and keep listening" : "停止任务并继续聆听")
      : state.stopShortcut ? l.stopKey : l.stop;
    button("stop", stopLabel);
    button("smallStop", stopLabel);
    id("grip").title = l.adjust;
    draft.placeholder = l.placeholder;
    id("stop").hidden = !state.busy && !state.listening && !pending;
    // Measure the draft with its actual space beside the annotation action.
    clear.hidden = !state.hasMarks;
    id("clearLabel").textContent = window.innerWidth < (state.en ? 430 : 380) ? l.compactClear : l.clear;
    clear.setAttribute("aria-label", l.clear);
    clear.title = l.clearHint;
    reserveAction();
    const repeat = state.listening && state.repeatSpeech && !state.reviewId && !pending;
    const repeatPrompt = state.busy && state.phase === "paused" && state.canResume ? l.repeatWhilePaused : l.repeatSpeech;
    // The microphone remains open during work. Its idle label must
    // not replace a running task's actual phase between ASR revisions.
    const working = state.listening && state.busy && !state.canResume && state.reviewId == null &&
      ["thinking", "looking", "acting"].includes(state.phase);
    const hiddenCaption = state.reviewId == null && !working && state.phase === "thinking";
    const reconnecting = state.listening && state.reconnecting && !state.reviewId && !pending;
    const showConnecting = connecting && !state.reviewId && !working && !state.canResume && !recovering && !reconnecting;
    const manageControl = state.controlPermissionId != null && state.phase === "error" &&
      !state.busy && !state.partial && !connecting && !state.reviewId && !recovering && !reconnecting;
    const content = (manageControl ? state.caption : "") ||
        (recovering && !state.reviewId ? (state.en ? "Waiting for microphone…" : "正在等待麦克风恢复") : "") ||
        (reconnecting ? (state.en ? "Reconnecting microphone…" : "语音正在重连…") : "") ||
        (showConnecting ? l.starting : "") ||
        state.partial || (state.memoryStatus && state.caption) || (!state.reviewId && state.listening && state.heard) || (repeat ? repeatPrompt : hiddenCaption ? "" : state.caption) ||
        (working ? (state.en ? "Working…" : "正在处理…") : state.listening ? l.listening : "");
    warning.hidden = !state.networkUnstable || pending || connecting || recovering || reconnecting || repeat ||
      state.reviewId != null || state.controlPermissionId != null || state.canResume ||
      ["waiting", "paused", "error"].includes(state.phase) || window.innerWidth < (state.en ? 175 : 140) || bounds.maxHeight < 145;
    id("networkLabel").textContent = state.en ? "Slow connection" : "网络不稳定";
    answer.hidden = !content && !voice && !state.canResume && state.reviewId == null;
    if (!visible || state.phase !== "ready" || state.listening || state.busy || state.hasMarks ||
        !answer.hidden || draft.value || composing || menuOpen) dismissInputHint();
    if (!voice) {
      // A short draft shares the resting pill. Expand only when it overflows
      // the one-line editor, and use the whole row for wrapped text.
      draft.style.height = "20px";
      bar.classList.remove("multiline");
      launcher.classList.remove("editing");
      const wide = !!draft.value && draft.scrollHeight > 21;
      launcher.classList.toggle("editing", wide);
      const expanded = wide && draft.scrollHeight > 21 && document.hasFocus() && document.activeElement === draft;
      bar.classList.toggle("multiline", expanded);
      if (expanded) {
        // Keep room for the controls and one line of the reply on a short display.
        const limit = Math.max(20, Math.min(bounds.editorHeight, bounds.maxHeight - (answer.hidden ? 70 : 104) - (warning.hidden ? 0 : 34)));
        draft.style.height = Math.min(limit, Math.max(draft.scrollHeight, 20)) + "px";
      } else if (wide) draft.scrollTop = 0;
    }
    if (caption.textContent !== content) caption.textContent = content;
    for (const control of [orb, mic]) {
      if (showConnecting) control.setAttribute("aria-describedby", "caption");
      else control.removeAttribute("aria-describedby");
    }
    answer.title = [state.target, ...(state.usage ? [state.usage.toLocaleString() + " " + l.usage] : [])]
      .filter(Boolean)
      .join(" · ");
    const phaseProgress = !state.memoryStatus && (state.phase === "looking" || state.phase === "acting");
    id("dots").hidden = !!state.reviewId || voice || !((phaseProgress && state.busy && !state.canResume) || showConnecting);
    answer.classList.toggle(
      "progress",
      !voice &&
        !state.reviewId &&
        !state.canResume &&
        state.busy &&
        phaseProgress &&
        !state.partial,
    );
    id("smallStop").hidden = !voice;
    id("controlSettings").hidden = !manageControl;
    id("controlSettings").textContent = l.controlSettings;
    id("edit").hidden = !canRecover("edit");
    id("retry").hidden = !canRecover("retry");
    id("retry").textContent = l.retry;
    button("retry", l.retry);
    id("edit").textContent = l.edit;
    button("edit", l.editLabel);
    id("resume").hidden = !state.canResume || !!draft.value.trim() || !!state.partial;
    id("resume").textContent = l.resume;
    id("approve").hidden = id("decline").hidden = !state.reviewId;
    id("approve").textContent = l.approve;
    id("decline").textContent = l.decline;
    const room = bounds.maxHeight - controls.offsetHeight - 46 - (warning.hidden ? 0 : 34);
    launcher.style.setProperty("--caption-limit", Math.max(16, Math.min(98, room)) + "px");
    updateHeight();
    updateSurface();
    const status = state.memoryStatus ?? "";
    if (status !== lastStatus) {
      lastStatus = status;
      if (status && content === state.caption) requestAnimationFrame(() => requestAnimationFrame(() => {
        if (lastStatus === status && !answer.hidden && caption.textContent === content && caption.getBoundingClientRect().width > 0)
          send("memory-status-visible", status);
      }));
    }
  }
  function packet(data: ArrayBuffer, level: number, capturedAt: number) {
    if (!active) return;
    if (Number.isFinite(level)) {
      if (!mic.classList.contains("meter")) mic.classList.add("meter");
      launcher.style.setProperty("--level", String(Math.max(0, Math.min(1, level * 5))));
    }
    if (draft.value.trim()) return;
    if (recording) ipc.send("side-dive:pcm", new Uint8Array(data), false, capturedAt);
    else if (pending) {
      if (!bufferedSpeech && data.byteLength === 1280 && speechEnergy(new Uint8Array(data)).voiced) {
        bufferedSpeech = true;
        send("buffered-speech");
      }
      if (queued.length < unsentVoiceMs / packetMs) queued.push({ data, at: capturedAt });
      else if (bufferedSpeech) {
        // Never hand off a truncated instruction.
        silence();
        send("microphone");
        render();
      }
    }
  }
  function cancelReopen() {
    initial = false;
    if (!reopening) return;
    silence();
    send("mute");
    render();
  }
  async function toggleVoice(shortcut = false, mode?: "voice" | "voiceWithEditor") {
    if (!state || menuOpen || composing) return;
    // A nonempty draft suspends audio. Keep it editable, including after
    // reopening the panel, and leave the mute button available.
    if (shortcut && state.listening) {
      folded = !folded && !draft.value.trim();
      render();
      if (!folded) draft.focus();
      return;
    }
    if (pending || state.listening || active) {
      silence();
      send("mute");
      render();
      draft.focus();
      return;
    }
    if (draft.value.trim()) {
      draft.focus();
      return;
    }
    clearFailure();
    const generation = ++session;
    reopening = !!mode;
    pending = true;
    folded = mode !== "voiceWithEditor";
    render();
    await startCapture(generation, mode);
  }
  function captureStatus(status: CaptureStatus) {
    const waiting = status !== "resumed";
    if (recovering === waiting) return;
    recovering = waiting;
    if (waiting) {
      // Drop worklet messages queued before a capture discontinuity.
      cutCapture();
      dropBuffered();
    }
    send("capture-status", status);
    render();
  }
  function captureFailed() {
    silence();
    send("microphone");
    render();
  }
  function restartCapture(generation: number) {
    if (generation !== session) return;
    if (!recording || !state?.listening) return captureFailed();
    releaseCapture();
    // A system sheet can stay up much longer than a device restart.
    // Keep one bounded-backoff retry while this visible listener owns
    // the grant. A real permission failure still retires it immediately.
    const delay = [150, 500, 1500][restarts++] ?? 3500;
    retry = setTimeout(() => {
      if (generation === session && recording && state?.listening) void startCapture(generation);
    }, delay);
  }
  async function startCapture(generation: number, mode?: "voice" | "voiceWithEditor") {
    const attempt = restarts;
    try {
      // Some capture devices advertise isolation but cannot provide it.
      // Prefer it when available without making it a condition of listening.
      const input = {
        channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: false,
        voiceIsolation: { ideal: true },
      };
      const audio = await navigator.mediaDevices.getUserMedia({ audio: input, video: false });
      if (generation !== session) {
        audio.getTracks().forEach((t) => t.stop());
        return;
      }
      active = audio;
      try {
        const settings = audio.getAudioTracks()[0]?.getSettings?.();
        if (settings) send("audio-settings", {
          echoCancellation: settings.echoCancellation,
          noiseSuppression: settings.noiseSuppression,
          autoGainControl: settings.autoGainControl,
          ...("voiceIsolation" in settings && typeof settings.voiceIsolation === "boolean" &&
            { voiceIsolation: settings.voiceIsolation }),
        });
      } catch { /* Optional capture diagnostics must not stop listening. */ }
      const track = audio.getAudioTracks()[0];
      if (!track) throw Error("missing audio device");
      const ctx = (context = new AudioContext({ sampleRate: 16000, latencyHint: "interactive" }));
      await ctx.audioWorklet.addModule(new URL("side-dive-pcm.js", location.href).href);
      if (generation !== session) return;
      const worker = (processor = new AudioWorkletNode(ctx, "side-dive-pcm"));
      captureCut = 0;
      worker.port.onmessage = (e) => {
        if (session !== generation || worker !== processor || e.data.cut !== captureCut || !capture?.packet()) return;
        if (recovering) captureStatus("resumed");
        if (capture.stable) restarts = 0;
        // A busy renderer may receive several messages at once. Timestamp the
        // final sample using the worklet clock before queueing it for IPC.
        const elapsed = ctx.currentTime - e.data.endFrame / ctx.sampleRate;
        const lag = Number.isFinite(elapsed) && elapsed > 0 ? Math.round(elapsed * 1000) : 0;
        packet(e.data.packet, e.data.level, Date.now() - lag);
      };
      const mute = ctx.createGain();
      mute.gain.value = 0;
      ctx.createMediaStreamSource(audio).connect(worker).connect(mute).connect(ctx.destination);
      capture = new CaptureContinuity(track, ctx, captureStatus, () => restartCapture(generation));
      await ctx.resume();
      if (generation !== session || worker !== processor || recording) return;
      if (mode) send("listen", "reopen");
      else send("listen");
    } catch (error) {
      if (generation !== session || attempt !== restarts) return;
      // Do not retry a revoked permission or an initial denied request.
      if (recording && recovering && (error instanceof DOMException &&
          ["NotReadableError", "AbortError", "NotFoundError"].includes(error.name))) {
        restartCapture(generation);
      } else captureFailed();
    }
  }
  function stop(emergency = false) {
    clearCloseHint();
    // Stop an operation without treating Stop as a voice endpoint. The
    // microphone button, double Escape and closing the panel still mute.
    if (!emergency && recording && state?.listening && !pending) {
      dropBuffered();
      cutCapture();
      send("stop", "task");
    } else {
      silence();
      send("stop");
    }
    if (!draft.value) publishDraft("draft", "");
    render();
    draft.focus();
  }
  function submit() {
    const value = draft.value.trim();
    if (!value) return;
    dropBuffered();
    editingSpeech = false;
    cutCapture();
    history.submit(value);
    submitted = value;
    offer = undefined;
    draft.value = "";
    send("submit", value);
    render();
  }
  ipc.on("side-dive:state", (_e, value: LauncherState) => {
    const first = !state;
    state = value;
    if (value.listening || value.partial || value.phase === "done" || value.phase === "waiting") clearFailure();
    if (value.listening && pending) {
      pending = reopening = false;
      recording = true;
      const buffered = queued.splice(0);
      bufferedSpeech = false;
      buffered.forEach(({ data, at }, i) => ipc.send("side-dive:pcm", new Uint8Array(data), i === buffered.length - 1, at));
    } else if (!value.listening && recording) silence();
    render();
    if (first) draft.focus();
  });
  ipc.on("side-dive:menu", (_e, open: boolean, refocus: boolean) => {
    menuOpen = open;
    if (open) cancelReopen();
    if (open) restoreEditor = document.activeElement === draft;
    else {
      menuClosedAt = performance.now();
      if (refocus && restoreEditor && document.hasFocus() && !bar.hidden) draft.focus();
      restoreEditor = false;
    }
    render();
  });
  ipc.on("side-dive:unsent", (_e, text: string, item?: RecoveryOffer) => {
    // Only the session can tell a model length rejection from an instruction
    // that failed locally before dispatch. Never infer that from a caption.
    if (!submitted || text !== submitted || draft.value || offer) return;
    if (!item || !Number.isSafeInteger(item.id) || item.id < 1) return;
    if (item.action !== "edit" && item.action !== "retry") return;
    offer = item;
    render();
  });
  ipc.on("side-dive:reset-history", () => {
    clearFailure();
    const saved = history.clear();
    if (saved !== undefined) draft.value = saved;
    render();
  });
  ipc.on("side-dive:restore", (_e, text: string) => {
    clearFailure();
    history.edited();
    draft.value = text;
    draft.setSelectionRange(draft.value.length, draft.value.length);
    render();
  });
  ipc.on("side-dive:silence", () => {
    silence();
    render();
  });
  function showEditor() {
    folded = false;
    render();
    draft.focus();
  }
  ipc.on("side-dive:focus", showEditor);
  ipc.on("side-dive:expand-voice", () => {
    if (voiceOrb && recording && state?.listening && !state.busy && !state.canResume && state.reviewId == null &&
        !menuOpen && !composing && !draft.value && !drag && document.hasFocus() &&
        document.visibilityState === "visible") showEditor();
  });
  ipc.on("side-dive:reopen-voice", (_e, mode: unknown) => {
    if (!initial) return;
    initial = false;
    if ((mode !== "voice" && mode !== "voiceWithEditor") || session || draft.value || submitted ||
        pending || recording || active || !document.hasFocus() || document.visibilityState !== "visible" ||
        state?.phase !== "ready" || state.busy || state.listening || state.partial || state.reviewId != null ||
        state.canResume) return;
    void toggleVoice(false, mode);
  });
  window.addEventListener("blur", cancelReopen);
  document.addEventListener("visibilitychange", () => { if (document.hidden) cancelReopen(); });
  ipc.on("side-dive:toggle-voice", () => void toggleVoice(true));
  mic.onclick = () => void toggleVoice();
  closeButton.onclick = () => {
    clearCloseHint();
    silence();
    send("hide");
  };
  // A physical press also pauses desktop control. The resulting layout can
  // move the button before pointerup. Accept the press while it still owns
  // the hit. Keyboard and accessibility activations have no pointer click.
  for (const control of [id("stop"), id("smallStop")]) {
    control.onpointerdown = event => {
      if (event.button !== 0 || event.isPrimary === false) return;
      event.preventDefault();
      stop();
    };
    control.onclick = event => { if (event.detail === 0) stop(); };
  }
  // Keep a multiline draft expanded under the pointer until click fires.
  clear.onmousedown = event => { if (event.button === 0) event.preventDefault(); };
  clear.onclick = () => send("clear");
  id("controlSettings").onclick = () => {
    if (!id("controlSettings").hidden && state?.controlPermissionId != null)
      send("control-settings", state.controlPermissionId);
  };
  id("retry").onclick = (event) => {
    if (event.detail > 1 || !offer || !document.hasFocus() || !canRecover("retry")) return;
    const id = offer.id;
    offer = undefined;
    draft.focus();
    render();
    send("retry", id);
  };
  id("edit").onclick = () => {
    if (!canRecover("edit")) return;
    draft.value = submitted;
    clearFailure();
    history.edited();
    publishDraft("draft", draft.value);
    draft.focus();
    draft.setSelectionRange(draft.value.length, draft.value.length);
    render();
    draft.scrollTop = draft.scrollHeight;
  };
  id("resume").onclick = () => {
    dropBuffered();
    cutCapture();
    send("resume");
  };
  id("approve").onclick = () => send("approve", state?.reviewId);
  id("decline").onclick = () => send("decline", state?.reviewId);
  orb.onclick = () => {
    if (!dragged) showEditor();
  };
  draft.onfocus = render;
  draft.onblur = render;
  window.addEventListener("focus", () => {
    render();
    if (state?.controlPermissionId != null) send("recheck-control", state.controlPermissionId);
  });
  window.addEventListener("blur", render);
  draft.addEventListener("compositionstart", () => {
    cancelReopen();
    composing = true;
    clearFailure();
    send("composition", true);
  });
  draft.addEventListener("compositionend", () => {
    if (!composing) return;
    composing = false;
    publishDraft("composition", draft.value);
    render();
  });
  draft.oninput = () => {
    cancelReopen();
    clearFailure();
    history.edited();
    dropBuffered();
    publishDraft("draft", draft.value);
    render();
  };
  window.addEventListener("keydown", (e) => {
    if (e.defaultPrevented || composing || menuOpen || e.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape" && e.timeStamp <= menuClosedAt) return;
    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.target !== draft) return;
      if (!document.hasFocus() || document.activeElement !== draft || bar.hidden) return;
      const item = history.navigate(draft.value, e.key === "ArrowUp", () => firstEditorLine(draft));
      if (!item) return;
      e.preventDefault();
      dropBuffered();
      clearFailure();
      draft.value = item.text;
      draft.setSelectionRange(item.text.length, item.text.length);
      render();
      draft.scrollTop = draft.scrollHeight;
      publishDraft(item.preview ? "recall" : "draft", item.text);
      return;
    }
    if (e.metaKey && !e.shiftKey && !e.altKey && !e.ctrlKey && e.code === "KeyD") {
      e.preventDefault();
      if (!e.repeat) void toggleVoice(true);
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && e.target === draft) {
      e.preventDefault();
      if (!e.repeat) submit();
    }
    if (e.key === "Escape" && !e.repeat && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
      e.preventDefault();
      const now = Date.now();
      if (lastEsc > 0 && now > lastEsc && now - lastEsc <= 1000) {
        lastEsc = 0;
        stop(true);
      } else {
        lastEsc = now;
        if (draft.value) {
          history.edited();
          draft.value = "";
          render();
          // Clearing the draft must not release the previous action during
          // the one-second stop gesture.
          const turn = session;
          setTimeout(() => {
            if (turn === session && lastEsc === now && !draft.value) {
              dropBuffered();
              publishDraft("draft", "");
            }
          }, 1000);
        }
      }
    }
  });
  function pointerMode(enabled: boolean) {
    if (pointer === enabled) return;
    pointer = enabled;
    send("hit", enabled);
  }
  window.addEventListener("mousemove", (e) => {
    if (drag) {
      if (!dragged && Math.hypot(e.screenX - drag.x, e.screenY - drag.y) < 4) return;
      const at = performance.now();
      send("drag", [e.screenX - drag.x, e.screenY - drag.y, at - drag.at]);
      drag = { x: e.screenX, y: e.screenY, at };
      dragged = true;
    } else {
      const rect = bar.getBoundingClientRect();
      pointerMode(
        !!(e.target as Element)?.closest("#bar,#answer,#orb,#close,#clear") ||
          (e.clientY < rect.bottom + 2 && e.clientX > rect.left - 8 && e.clientX < rect.right + 8 && !folded),
      );
    }
  });
  for (const el of [id("grip"), orb, bar]) {
    el.onmousedown = (e) => {
      if (e.button !== 0 || (el === bar && e.target !== bar)) return;
      drag = { x: e.screenX, y: e.screenY, at: performance.now() };
      dragged = false;
      pointerMode(true);
      e.preventDefault();
    };
  }
  function finishDrag() {
    if (drag && dragged) send("snap");
    drag = undefined;
  }
  window.addEventListener("mouseup", finishDrag);
  window.addEventListener("blur", finishDrag);
  window.addEventListener("beforeunload", () => {
    clearTimeout(hintTimer);
    clearCloseHint();
    clearFailure();
    history.clear();
    silence();
  });
}
window.addEventListener("DOMContentLoaded", () => {
  if (location.hash === "#pointer") {
    document.body.replaceChildren();
    setupPointer();
  } else if (location.hash === "#marks") setupMarks(id("annotations"), id("desktop-reply"));
  else panel();
});
