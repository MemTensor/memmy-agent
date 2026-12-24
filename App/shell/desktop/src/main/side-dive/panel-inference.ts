import { setTimeout as delay } from "node:timers/promises";
import type { SideDivePreferences } from "@memmy/desktop-interface";
import { commandResults } from "./feedback.js";
import { hasInputBoundary, inputStatus } from "./input-boundary.js";
import type { Connect, Planner, Request } from "./model-protocol.js";
import { RealtimeToolModel, type RealtimeOptions } from "./realtime.js";
import { speechLandmarks } from "./speech-landmarks.js";
import { retainedPicture } from "./sequence.js";
import type { SessionOptions, SideDiveSession } from "./session.js";
import { createSerialInference } from "./task-inference.js";

type Options = {
  current(): boolean;
  preferences(): SideDivePreferences;
  voiceAllowed(): boolean;
  duplexVoice?: boolean;
  employee: Connect;
  realtime?: RealtimeOptions;
  planner(channel: Connect): Planner;
  resetHistory(): void;
};
type Ports = Pick<SessionOptions, "plan" | "locateScene" | "planSpeechPicture" | "planSpeech" | "openSpeech" | "observeDuringInput" |
  "acknowledge" | "prepareRealtime" | "prepareReview" | "endReview" | "endModel">;

// Without a matching outstanding tool call, refresh the implicit visual
// context. Never strip a time comparison or the user's explicit evidence.
export function settledVisual(request: Request): Request {
  const { view, screenTransition: change } = request;
  const last = request.recentCommands?.at(-1);
  if (!change?.revisionChanged || change.anchor !== "preflight" || !last ||
      !request.submissionID || change.commandID !== last.commandID || change.toCapture !== request.captureTime ||
      !view?.videoPicture || !view.image || !view.observation || view.receipt !== last.receipt ||
      last.receipt.dispatch !== "sent" || last.app !== view.app || last.window !== view.window ||
      (last.source && last.source.submissionID !== request.submissionID) ||
      request.freshVisual || request.speechID || request.pacing || request.clipboard ||
      request.guideOnly || request.earlier || request.later || request.pendingAction || request.partialSpeech)
    return request;
  return { ...request, freshVisual: true, liveHistory: undefined, preceding: undefined };
}

// Retain a capture boundary and an opaque local call identity only. A newer
// picture cannot, by itself, tie an input to the preceding model decision.
function decisionFrame(r: Request, call: symbol | undefined) {
  const c = r.sessionContext, v = r.view, f = v?.frame;
  if (!call || !c || !r.submissionID || !v?.videoPicture || !v.image || !v.observation ||
      !r.pixels || r.omitFrameTime || !f?.captureTime || f.captureTime !== r.captureTime ||
      c.frame !== f.captureTime || f.generation == null || f.inspection || f.pid !== v.pid ||
      f.window !== v.window || !hasInputBoundary(f) || inputStatus(f) !== "ready" ||
      r.verifyResult || r.guideOnly || r.partialSpeech || r.pendingAction || r.previousInputPending ||
      r.earlier || r.later || r.clipboard || r.pacing) return;
  const { jpeg: _jpeg, ...frame } = f;
  return {
    call, frame, capture: f.captureTime, version: c.version, plan: c.plan, actions: c.actionCount,
    scope: JSON.stringify([c.sessionID, c.intent, c.revision, r.submissionID, r.taskID, v.app,
      v.pictureSize ?? f.pictureSize ?? v.imageSize]),
    count: r.recentCommands?.length ?? 0, last: r.recentCommands?.at(-1)?.id,
  };
}

type DecisionFrame = ReturnType<typeof decisionFrame>;
function followsDecision(r: Request, before: DecisionFrame, call: symbol | undefined) {
  const next = decisionFrame(r, call), entries = r.recentCommands, change = r.screenTransition;
  const view = r.view, evidence = r.sessionContext?.actions;
  if (!before || !next || !view || !evidence || before.call !== next.call || before.scope !== next.scope ||
      next.version <= before.version || next.plan !== before.plan + 1 || !entries || !change ||
      change.fromCapture < before.capture || change.toCapture <= change.fromCapture ||
      !retainedPicture(before.frame, next.frame) || next.frame.inputRevision !== before.frame.inputRevision ||
      inputStatus(before.frame, next.frame) !== "ready") return false;
  const added = next.actions - before.actions;
  if (added < 1 || added > evidence.length || next.count !== before.count + added ||
      entries.at(-added - 1)?.id !== before.last) return false;
  return entries.slice(-added).every((entry, i) => {
    const action = evidence[evidence.length - added + i];
    return (action.state === "sent" || action.state === "confirmed") && action.op === entry.command.op &&
      entry.app === view.app && entry.window === view.window && !!entry.source &&
      entry.source.submissionID === r.submissionID && entry.source.app === entry.app &&
      entry.source.window === entry.window && entry.receipt.dispatch === "sent" &&
      !entry.receipt.no_replay && entry.receipt.text_effect !== "mismatch";
  });
}

// The panel owns one decision channel. Speech, approved window sampling and
// connection setup stay live, but a device receipt always precedes the next
// model decision. The display planner owns targeting, including voice turns.
export function createPanelInference(o: Options) {
  const { current, voiceAllowed, realtime: transport } = o;
  let listening = false;
  let preparedFor: string | undefined;
  const optedIn = () => {
    const p = o.preferences();
    return p.connection === "realtime" && p.realtimeAudio === true;
  };
  // Duplex audio owns a separate long-lived socket. A speculative
  // planner would occupy a second provider session even during silence.
  const onDemand = !!o.duplexVoice && transport?.protocol === "qwen-omni-realtime";
  const audio = !!transport && !o.duplexVoice && optedIn();
  const microphone = () => audio && listening && current() && optedIn() && voiceAllowed() &&
    transport?.voiceAllowed?.() !== false;
  const realtime = transport && new RealtimeToolModel({ commitOnTranscript: audio, ...transport,
    ...(onDemand && { purpose: "display" as const }), voiceAllowed: microphone });
  const primary = realtime;
  const connect: Connect = async () => current() ? primary ?? o.employee() : undefined;
  let activeThinking: boolean | undefined;
  const modelPreferences = (p = o.preferences()) => {
    activeThinking ??= p.thinkingEnabled;
    return activeThinking === p.thinkingEnabled ? p : { ...p, thinkingEnabled: activeThinking };
  };
  const inference = createSerialInference({
    current, connect, primary, planner: o.planner,
  });
  // Qwen commits audio before generating. A replaceable transcript hypothesis
  // can be reviewed while the microphone is still writing to its media socket.
  // These previews enter SpeechPlanning only, outside the device command path.
  const planSpeech: Planner | undefined = audio && transport?.protocol === "qwen-omni-realtime"
    ? async function* (request, signal) {
        if (!microphone() || !request.partialSpeech || !request.fromVoice || !request.view?.image) return;
        await delay(280, undefined, { signal });
        if (!microphone() || signal.aborted) return;
        const preview = new RealtimeToolModel({ ...transport, current: () => microphone() && !signal.aborted });
        try {
          const decode = o.planner(async () => ({
            stream: (messages, fast, active, turn) => preview.stream(messages, fast, active, turn, true),
          }));
          for await (const item of decode(request, signal)) {
            if (!microphone() || signal.aborted) return;
            if (item.speechProposal) yield item;
          }
        } finally { preview.close(); }
      }
    : undefined;
  const warmVoice = () => {
    if (onDemand || !current() || !voiceAllowed() || audio) return;
    // Only prepare the normal channel. Never open an extra decoder per phrase.
    if (!listening) void primary?.prepare().catch(() => {});
  };
  const warmMicrophone = () => {
    if (microphone()) void realtime?.warmSpeech().catch(() => {});
  };
  function stopSpeech() {
    preparedFor = undefined;
    realtime?.stopSpeech();
  }
  let prewarm: NodeJS.Timeout | undefined;
  const releaseEmpty = () => {
    if (!prewarm) return;
    clearTimeout(prewarm);
    prewarm = undefined;
    primary?.close();
  };
  function setListening(enabled: boolean) {
    if (enabled === listening) {
      if (enabled && audio && !microphone()) stopSpeech();
      return;
    }
    listening = enabled;
    if (listening) {
      void warmVoice();
      warmMicrophone();
    } else { releaseEmpty(); stopSpeech(); }
  }
  function openVoice(runner: Pick<SideDiveSession, "openSpeech">, source: "microphone" | "transcript") {
    if (!current() || !voiceAllowed() || !listening || (audio && !microphone())) {
      stopSpeech();
      return;
    }
    void warmVoice();
    return runner.openSpeech(source);
  }
  let previous: DecisionFrame;
  const endReview = () => {
    previous = undefined;
    inference.retire();
    // Retirement ends the task, not a single step or user utterance.
    // The voice channel is separate and keeps listening.
    // A navigation lease can end before the user's first full request.
    // An app launch needs no picture proposal. Keep only an unused empty
    // speech handshake, with its original expiry. A completed proposal,
    // any media, a mute or a change of owner still retires immediately.
    if (onDemand && !(prewarm && listening && current() && voiceAllowed() && primary?.emptyPreparation)) {
      clearTimeout(prewarm);
      prewarm = undefined;
      primary?.close();
    }
  };
  const ports: Ports = {
    planSpeech,
    locateScene: onDemand && transport ? speechLandmarks(transport, () =>
      current() && listening && optedIn() && voiceAllowed() && transport.voiceAllowed?.() !== false) : undefined,
    // A replaced utterance must not leave an outstanding tool response
    // or an implicit picture on the settled desktop conversation.
    planSpeechPicture: onDemand && transport ? async (desktop, id, signal) => {
      const valid = () => !signal.aborted && current() && listening && voiceAllowed() && desktop.current();
      if (!valid() || !primary?.emptyPreparation) return;
      const model = new RealtimeToolModel({ ...transport, purpose: "display", current: valid, voiceAllowed: () => false });
      if (!model.adoptPreparation(primary)) return;
      clearTimeout(prewarm);
      prewarm = undefined;
      const close = () => model.close();
      signal.addEventListener("abort", close, { once: true });
      try {
        await model.stage(id, desktop.image, signal);
        if (valid()) return o.planner(async () => valid() ? model : undefined);
      } catch { /* optional media, use the ordinary display path */ }
      close();
    } : undefined,
    plan(request, ...args) {
      clearTimeout(prewarm);
      prewarm = undefined;
      const preferences = modelPreferences(request.preferences);
      // One short window for a possible correction. A long-running plan,
      // repeated frames and receipts cannot keep an idle VAD socket alive.
      if (request.fromVoice && request.submissionID && request.submissionID !== preparedFor && microphone()) {
        preparedFor = request.submissionID;
        warmMicrophone();
      }
      const id = request.submissionID;
      if (!realtime || !id) return inference.plan({ ...request, preferences }, ...args);
      const settled = settledVisual(request);
      // An open action-media item can only end with one picture. A separate
      // source window may require another image even on a continued task.
      const retain = settled !== request && current() &&
        (!request.previousWindows?.[0]?.image || realtime.canUpdate(id)) &&
        followsDecision(request, previous, realtime.pendingResult(id));
      previous = undefined;
      // The next tool output contains the new command results and current
      // picture together. Do not separately acknowledge and detach this call.
      if (settled !== request && !retain && current() && request.recentCommands?.length)
        realtime.acknowledge(id, commandResults(request.recentCommands.slice(-1)));
      const view = retain ? { ...request, liveHistory: undefined } : settled;
      const stream = inference.plan({ ...view, preferences }, ...args);
      return (async function* () {
        for await (const item of stream) {
          if (item.plan && current() && !args[0].aborted)
            previous = decisionFrame(request, realtime.pendingResult(id));
          yield item;
        }
      })();
    },
    openSpeech: audio && realtime ? () => {
      if (microphone()) return realtime.speech();
      stopSpeech();
    } : undefined,
    observeDuringInput: realtime ? (image, valid) => current() && realtime.observe(image, valid) : undefined,
    acknowledge: realtime ? (id, report) => { if (current()) realtime.acknowledge(id, report); } : undefined,
    endReview,
    prepareReview: onDemand && realtime ? (id, source) => {
      if (current()) void realtime.prepareReview(id, source).catch(() => {});
    } : undefined,
    prepareRealtime: realtime && !audio ? source => {
      // The task owns a committed warm-up. It is released by endReview,
      // even if planning is cancelled during the first desktop capture.
      if (source === "display") {
        if (onDemand && current()) {
          clearTimeout(prewarm);
          prewarm = undefined;
          void realtime.prepare().catch(() => {});
        }
        return;
      }
      // A speech warm-up can precede a task and has its own expiry.
      if (onDemand) {
        if ((source !== "voice" && source !== "handoff") || !listening || !current() || !voiceAllowed()) return;
        if (source === "handoff" && (prewarm || !optedIn())) return;
        // prepare() creates the exchange synchronously. Attach an expiry
        // only to an empty exchange, never to an ongoing navigation.
        void realtime.prepare().catch(() => {});
        if (!realtime.emptyPreparation) return;
        clearTimeout(prewarm);
        prewarm = setTimeout(releaseEmpty, 15000);
        prewarm.unref?.();
        return;
      }
      if (source !== "handoff") void realtime.prepare().catch(() => {});
    } : undefined,
    endModel() {
      setListening(false);
      endReview();
      activeThinking = undefined;
      primary?.close();
      o.resetHistory();
    },
  };
  return {
    connect, modelPreferences, ports, setListening, warmVoice, openVoice,
    // Voice owns its own prepared connection.
    prepare: () => audio || onDemand ? undefined : primary?.prepare().catch(() => {}),
  };
}
