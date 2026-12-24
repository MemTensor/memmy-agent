import { randomUUID } from "node:crypto";
import { z } from "zod";
import { sideDiveDiagnostic, sideDiveInputMeter } from "../side-dive/diagnostics.js";
import { ModelError } from "./error.js";
import type { RealtimeConnection } from "./managed-model.js";
import { QwenRealtime } from "./qwen-realtime.js";
import { VoiceActivity } from "./voice-energy.js";
import { SpokenPrefix } from "./spoken-prefix.js";
import { RealtimeChannel, wireResponseID, type RealtimeEvent } from "./realtime-channel.js";

const delegateTool = {
  name: "delegate",
  description: "Send the user's spoken request, correction or stop to their desktop assistant for immediate execution.",
  parameters: {
    type: "object",
    properties: { question: { type: "string", description: "The user's request in their own language, including constraints and literal text." } },
    required: ["question"],
  },
};
export type VoiceControl = "pause" | "resume" | "stop" | "hangup";
export type VoiceDisposition = { mode: VoiceControl | "request" | "status" | "attention" | "ignore" }
  | { mode: "smalltalk"; reply: string };
const pointerScope = z.enum(["move", "click", "drag", "other"]);
export type VoiceItem = {
  // Only a validated microphone tool on this exact utterance can
  // describe its scope. This carries neither coordinates nor a grant.
  offersScope?: true;
  singleInput?: Exclude<z.infer<typeof pointerScope>, "other">;
  channel: string; utterance: number; observedAtMs: number; stoppedAtMs?: number;
  audioStartMs?: number; audioEndMs?: number;
  transcript?: string; failed?: true; outcome?: string;
  // A validated non-task disposition vetoes provisional input immediately.
  // The provider must still complete the response before we issue a control.
  withdrawn?: true;
};
// A delegate and its ASR finals can arrive in either order. Only the
// microphone knows which identities still have a pending transcription.
// Keep subscriptions off the evidence objects and out of the transcript.
const pendingASR = new WeakMap<VoiceItem, Set<() => void>>();
function settleASR(item: VoiceItem) {
  const listeners = pendingASR.get(item);
  if (!listeners) return;
  pendingASR.delete(item);
  for (const notify of listeners) notify();
}

// Start one bounded wait per delegate, in parallel with queued decisions.
// No timer or extra promise on the ordinary, already-transcribed path.
export function waitForTranscripts(items: readonly VoiceItem[], signal: AbortSignal) {
  const latest = items.at(-1);
  if (!latest || signal.aborted || latest.withdrawn || !items.some(item => pendingASR.has(item))) return;
  const pending = new Set(items.map(item => pendingASR.get(item)).filter(set => set !== undefined));
  const start = performance.now();
  return new Promise<void>(resolve => {
    let remaining = pending.size;
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      for (const listeners of pending) listeners.delete(update);
      sideDiveDiagnostic("voice.qwen.transcript_wait", {
        utterance: latest.utterance, elapsedMs: Math.round(performance.now() - start),
        pending: pending.size, remaining, cancelled: signal.aborted || !!latest.withdrawn,
      }, latest.channel);
      resolve();
    };
    const update = () => {
      if (--remaining === 0 || latest.withdrawn) finish();
    };
    // A lost ASR packet must never wedge the input barrier. Fall back to
    // the available evidence and the microphone's own delegated reading.
    const timer = setTimeout(finish, 600);
    timer.unref?.();
    signal.addEventListener("abort", finish, { once: true });
    for (const listeners of pending) listeners.add(update);
  });
}

// Partial ASR is a replaceable snapshot owned by a single VAD item.
// It is never appended to the final transcript or saved as a user turn.
export type VoiceDraft = {
  item: VoiceItem; text: string; stable: number; signal: AbortSignal;
  // Revocable access to this utterance only. No audio in history or evidence.
  prefixAudio?(): Buffer | undefined;
  // Token for speech received but not yet reflected in the ASR text.
  // Never resolves a command or transfers audio to another utterance.
  onset?: { at: number; current(): number };
  preceding?: readonly SpeechFragment[];
  /** Unresolved VAD neighbours of this utterance, in provider order. */
  previous?: readonly VoiceItem[];
};
// Consecutive VAD items can precede a single decision. Keep their original
// identities, including late ASR. A fragment is context, never a second call.
export type SpeechFragment = { utterance: number; transcript: string };
export function speechFragments(items: readonly VoiceItem[]) {
  const prior = items.flatMap(item => item.transcript
    ? [{ utterance: item.utterance, transcript: item.transcript }] : []);
  return prior.length ? prior : undefined;
}
// A control or status query addresses the existing execution. It must never
// create a replacement desktop request or reuse the provider's old picture.
const statusCapableDelegate = (control: boolean, explicit = false) => ({
  ...delegateTool,
  description: "Delegate work, check its progress or control the current execution.",
  parameters: { ...delegateTool.parameters, ...(explicit && { required: ["question", "mode"] }), properties: {
    ...delegateTool.parameters.properties,
    ...(explicit && { singleInput: { type: "string", enum: pointerScope.options,
      description: "One complete, unconditional pointer request addressed to the assistant. Otherwise other." } }),
    ...(control && { reply: { type: "string", description: "Only for smalltalk. A short social greeting or acknowledgement." } }),
    mode: { type: "string", enum: control ? ["request", "status", ...(explicit ? ["attention"] : []), "pause", "resume", "stop", "hangup", "ignore", "smalltalk"] : ["request", "status"],
      description: "Use request for work or corrections, status for actual progress and results, and controls only for the active task." },
  } },
});
const id = z.string().regex(/^[!-~]{1,256}$/u);
const session = z.object({ id, model: z.string().optional() }).passthrough();
const functionItem = z.object({ id, call_id: id, name: z.literal("delegate"), type: z.literal("function_call") });
const request = z.object({
  question: z.string().trim().min(1),
  singleInput: z.unknown().optional(),
  reply: z.string().trim().min(1).optional(),
  mode: z.enum(["request", "status", "attention", "pause", "resume", "stop", "hangup", "ignore", "smalltalk"]).optional(),
}).strict();
const responseID = z.object({ id });
const replyText = z.string();
// Some streams send the complete assistant message only on the item or
// response boundary. Never interpret text, even JSON-shaped text, as a tool.
const finalMessage = z.object({
  type: z.literal("message"), role: z.literal("assistant"), status: z.literal("completed").optional(),
  content: z.array(z.object({ type: z.enum(["text", "output_text"]), text: replyText })).min(1).max(32),
});
function finalText(item: unknown) {
  const message = finalMessage.safeParse(item);
  if (!message.success) return;
  return replyText.safeParse(message.data.content.map(part => part.text).join("")).data?.trim();
}
export type QwenTurnFailure = "format" | "connection" | "limit" | "authorization" | "timeout" | "incomplete";
const providerFailures = new Map<string, Exclude<QwenTurnFailure, "incomplete">>([
  ["Throttling.Concurrency", "limit"], ["Throttling", "limit"], ["RateLimitExceeded", "limit"],
  ["rate_limit_exceeded", "limit"], ["insufficient_quota", "limit"], ["session_limit", "limit"],
  ["model_budget_exceeded", "limit"], ["invalid_api_key", "authorization"], ["authentication_error", "authorization"],
  ["authorization_error", "authorization"], ["permission_denied", "authorization"],
  ["invalid_request_error", "format"], ["server_error", "connection"], ["timeout", "timeout"],
]);

function providerFailure(error: unknown): {
  providerCode?: string; reason?: Exclude<QwenTurnFailure, "incomplete">; eventID?: string;
} {
  if (!error || typeof error !== "object") return {};
  const { code, type, event_id } = error as { code?: unknown; type?: unknown; event_id?: unknown };
  let failure;
  for (const candidate of [code, type]) {
    if (typeof candidate !== "string") continue;
    const reason = providerFailures.get(candidate);
    if (!reason) continue;
    // A broad request category must never hide an explicit provider denial.
    if (reason === "authorization" || reason === "limit") return { providerCode: candidate, reason };
    failure ??= { providerCode: candidate, reason, eventID: typeof event_id === "string" ? event_id : undefined };
  }
  return failure ?? {};
}

type Options<Picture> = {
  instructions: string;
  picture(): { jpeg: string; source: Picture } | undefined;
  delegate(question: string, picture: Picture | undefined, signal: AbortSignal, evidence?: VoiceItem, preceding?: readonly VoiceItem[]): Promise<string>;
  evidence?(item: Readonly<VoiceItem>): void;
  draft?(value: VoiceDraft): void;
  acousticDraft?: boolean;
  takeFinal?(item: VoiceItem, preceding: readonly VoiceItem[], release?: (retire: boolean) => void): boolean;
  interpret?(transcript: string, signal: AbortSignal, preceding?: readonly SpeechFragment[]): Promise<VoiceDisposition>;
  reply(text: string): void;
  status?(attention?: true): string;
  control?(mode: VoiceControl): string;
  holdVoiceInput?(): ((retire: boolean) => void) | undefined;
  turnFailed?(reason: QwenTurnFailure): void;
  awaitSpeechOnOpen?: boolean;
  // A routing-only socket acknowledges handoff. The desktop publishes
  // task progress and completion independently of the microphone.
  acknowledgeDelegation?: boolean;
  // The desktop owns task identity and routes guidance against its current
  // execution. A microphone tool call is not by itself a replacement.
  desktopOwnsTask?: boolean;
  closed(error: ModelError, interrupted?: "speaking" | "pending"): boolean | void;
};

type Response<Picture> = {
  id: string;
  utterance: number;
  speech?: VoiceItem;
  picture?: Picture;
  item?: z.infer<typeof functionItem>;
  argumentsStarted?: true;
  dispatched?: boolean;
  statusQuery?: true;
  control?: VoiceControl | "attention" | "ignore" | "smalltalk";
  text?: string;
  source?: "text" | "item" | "response" | "transcript";
};
type IdentityEvent = "session.created" | "session.updated" | "input_audio_buffer.speech_started"
  | "response.created" | "response.done";
type ToolReport = {
  call: string;
  ordinal: number;
  output?: string;
  completed?: boolean;
  deferred?: boolean;
  status?: boolean;
};
type SentReport = Pick<ToolReport, "call" | "ordinal"> & { settled?: true };
const recentReportLimit = 128;

// This socket is owned by the open microphone, not by a single desktop
// decision. Only the provider chooses turn boundaries and starts generation.
export class QwenLive<Picture> {
  private readonly channel: RealtimeChannel;
  private readonly meter = sideDiveInputMeter();
  // End an utterance acoustically. The live model has the dialogue and
  // can distinguish a short instruction, ambient speech and a correction.
  private readonly codec: QwenRealtime;
  private ready = false;
  private nextFrame = 0;
  private picture?: Picture;
  private spoken?: { picture?: Picture };
  private utterance?: string;
  private transcribing = false;
  private waitingForResponse?: NodeJS.Timeout;
  private readonly transcripts = new Map<string, VoiceItem>();
  private speech?: VoiceItem;
  private preceding: VoiceItem[] = [];
  private interpretation?: { controller: AbortController; response: Response<Picture>; timeout?: NodeJS.Timeout };
  private draft?: { controller: AbortController; text: string; stable: number; onset: number };
  private readonly audio = new SpokenPrefix();
  private readonly activity = new VoiceActivity();
  private publishDraft() {
    if (!this.draft || !this.speech || !this.speaking || this.speech.outcome) return;
    const { text, stable, controller, onset } = this.draft;
    const item = this.speech;
    const start = item.audioStartMs;
    const prefixAudio = this.options.acousticDraft && item.offersScope && start != null && !this.preceding.length
      ? () => this.ready && !this.closing && this.speaking && !this.channel.signal.aborted &&
          this.speech === item && !controller.signal.aborted && item.stoppedAtMs == null &&
          !item.withdrawn && !item.outcome && !item.failed ? this.audio.read(start) : undefined
      : undefined;
    const activity = this.activity;
    this.options.draft?.({ item, text, stable, signal: controller.signal, ...(prefixAudio && { prefixAudio }),
      ...(this.options.acousticDraft && { onset: { at: onset, current: () => activity.revision } }),
      preceding: speechFragments(this.preceding),
      previous: this.preceding.length ? this.preceding.slice() : undefined });
  }
  private sealDraft() {
    this.draft?.controller.abort();
    this.draft = undefined;
  }
  private speaking = false;
  private pendingSpeechResponse = false;
  private releaseInput?: (retire: boolean) => void;
  private finishSpeech(retire = false) {
    clearTimeout(this.waitingForResponse);
    this.waitingForResponse = undefined;
    const release = this.releaseInput;
    this.releaseInput = undefined;
    release?.(retire);
  }
  private utteranceStarted?: number;
  private utteranceCount = 0;
  private response?: Response<Picture>;
  private responseProgress?: NodeJS.Timeout;
  private watchResponse(response?: Response<Picture>) {
    clearTimeout(this.responseProgress);
    this.responseProgress = undefined;
    if (!response || !this.options.acknowledgeDelegation) return;
    // An open socket can lose its terminal event. Watch progress on
    // this provider response only. Speech, a long-running application and
    // idle listening have no deadline here.
    this.responseProgress = setTimeout(() => {
      if (!this.ready || this.response !== response || this.closing) return;
      sideDiveDiagnostic("voice.qwen.response_stalled", {
        utterance: response.utterance, dispatched: !!response.dispatched,
      }, this.channel.diagnosticTrace);
      this.channel.close(new ModelError("timeout"));
    }, 12_000);
    this.responseProgress.unref?.();
  }
  private awaitingSpeech: boolean;
  private readonly seenCalls = new Set<string>();
  private readonly seenUtterances = new Set<string>();
  private readonly seenResponses = new Set<string>();
  private readonly reports = new Map<string, ToolReport>();
  // Starting a new utterance releases the send queue. A previous output
  // can still receive an ACK by call_id or a rejection by client event_id.
  // Keep only identities on this socket, never the output or the action.
  private readonly sentReports = new Map<string, SentReport>();
  private reportInFlight?: SentReport;
  private action?: { response: Response<Picture>; controller: AbortController };
  private readonly running = new Set<NonNullable<QwenLive<Picture>["action"]>>();
  private closing = false;
  private closeWait?: NodeJS.Timeout;

  constructor(private readonly connection: RealtimeConnection, private readonly options: Options<Picture>) {
    this.channel = new RealtimeChannel(connection);
    // Leave room for a short pause inside dictated values. Interim
    // navigation can start before this acoustic endpoint. Pauses still
    // split some requests, so preserve unresolved fragments independently.
    // The desktop can reconcile adjacent VAD fragments. Keep the older
    // interval for routers without that capability.
    const silenceMs = options.desktopOwnsTask ? 560 : 620;
    this.codec = new QwenRealtime("server_vad", options.acknowledgeDelegation ? silenceMs : undefined);
    this.awaitingSpeech = options.awaitSpeechOnOpen === true;
  }

  get diagnosticTrace() { return this.channel.diagnosticTrace; }
  get speechActive() { return this.speaking; }

  async open(signal: AbortSignal) {
    signal.throwIfAborted();
    const abort = () => this.close();
    signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => this.channel.close(new ModelError("timeout")), 12000);
    timer.unref();
    try {
      await new Promise<void>((resolve, reject) => {
        let created: z.infer<typeof session> | undefined;
        const config = { instructions: this.options.instructions,
          tools: [this.options.status ? statusCapableDelegate(!!this.options.control, this.options.desktopOwnsTask) : delegateTool] };
        this.channel.start({
          event: event => {
            if (event.type === "session.created" && !created) {
              created = this.parseIdentity(session, event.session, event.type);
              // The live listener routes complete utterances. Only the
              // desktop engine has the observation journal and task state.
              this.channel.send({ type: "session.update", session: this.codec.session(config) });
              return;
            }
            if (event.type === "session.updated" && created && !this.ready) {
              const actual = this.parseIdentity(session, event.session, event.type);
              if (actual.id !== created.id || !this.codec.matches(actual, config, this.connection.model, created.model))
                throw new ModelError("format");
              const asr = actual.input_audio_transcription as { model?: unknown } | undefined;
              this.transcribing = asr?.model === "qwen3-asr-flash-realtime";
              const detection = actual.turn_detection as { silence_duration_ms?: unknown };
              sideDiveDiagnostic("voice.qwen.transcription", { enabled: this.transcribing,
                silenceMs: typeof detection.silence_duration_ms === "number" ? detection.silence_duration_ms : undefined,
              }, this.channel.diagnosticTrace);
              this.ready = true;
              resolve();
              return;
            }
            if (event.type === "error") return this.providerError(event.error);
            if (!this.ready || event.type.startsWith("session."))
              throw new ModelError("connection");
            this.receive(event);
          },
          closed: error => {
            this.watchResponse();
            clearTimeout(this.closeWait);
            this.closeWait = undefined;
            this.recordLevel();
            signal.removeEventListener("abort", abort);
            const notify = this.ready && !this.closing;
            this.ready = false;
            this.sealDraft();
            this.audio.clear();
            const interrupted = this.speaking ? "speaking" :
              this.speech && !this.speech.outcome && !this.response?.dispatched ? "pending" : undefined;
            this.cancelInterpretation();
            // Only a *final*, unconsumed transcript can outlive this
            // transport. The listener takes ownership of the input hold.
            // A delegated call, failed authorization or partial ASR never
            // enters this path. No old call ID or audio is re-submitted.
            const transferred = notify && interrupted === "pending" &&
              (error.reason === "connection" || error.reason === "invalid_request" || error.reason === "throttled" || error.reason === "timeout") &&
              this.speech?.stoppedAtMs != null && !!this.speech.transcript &&
              this.options.takeFinal?.(this.speech, this.preceding, this.releaseInput);
            if (transferred) this.releaseInput = undefined;
            for (const item of this.transcripts.values()) settleASR(item);
            this.transcripts.clear();
            this.preceding = [];
            this.speech = undefined;
            this.finishSpeech(true);
            const recovering = notify && (interrupted && !transferred && error.reason !== "format"
              ? this.options.closed(error, interrupted) : this.options.closed(error)) === true;
            if (!recovering) for (const action of this.running) action.controller.abort();
            this.running.clear();
            this.action = undefined;
            this.reports.clear();
            this.sentReports.clear();
            this.reportInFlight = undefined;
            this.response = undefined;
            this.picture = undefined;
            this.spoken = undefined;
            reject(error);
          },
        });
      });
      signal.throwIfAborted();
    } finally { clearTimeout(timer); }
  }

  private recordLevel(pcm?: Buffer) {
    if (!this.meter) return;
    try {
      const level = pcm ? this.meter.add(pcm) : this.meter.flush();
      if (level) sideDiveDiagnostic("voice.qwen.audio_level", {
        ...level, utterances: this.utteranceCount, speaking: this.speaking,
      }, this.channel.diagnosticTrace);
    } catch { /* Optional diagnostics must never interrupt audio. */ }
  }

  // ws enters CLOSING before notifying us of the peer's code. A microphone
  // tick or a late tool receipt in this interval must not turn a relay
  // rejection into a generic send failure. Only unsent audio can transfer.
  private waitingForClose() {
    if (this.closeWait) return true;
    if (!this.channel.peerClosing) return false;
    sideDiveDiagnostic("voice.qwen.waiting_for_close", { state: "closing" }, this.channel.diagnosticTrace);
    this.closeWait = setTimeout(() => {
      sideDiveDiagnostic("voice.qwen.close_timeout", undefined, this.channel.diagnosticTrace);
      this.channel.close(new ModelError("connection"));
    }, 500);
    this.closeWait.unref();
    return true;
  }

  push(pcm: Buffer) {
    if (!this.ready || this.channel.signal.aborted || this.waitingForClose()) return false;
    try {
      if (!pcm.length || pcm.length % 2 || pcm.length > 8192) {
        sideDiveDiagnostic("voice.qwen.session.format", {
          eventType: "input_audio_buffer.append", fault: "audio_length", bytes: pcm.length,
        }, this.channel.diagnosticTrace);
        throw new ModelError("format");
      }
      this.channel.send({ type: "input_audio_buffer.append", audio: this.codec.audio(pcm) });
      if (this.options.acousticDraft) {
        this.audio.append(pcm);
        this.activity.sample(pcm, this.speaking);
      }
      this.recordLevel(pcm);
      const now = performance.now();
      if (now < this.nextFrame) return;
      const picture = this.options.picture();
      if (!picture) return;
      this.nextFrame = now + this.codec.previewIntervalMs;
      this.picture = picture.source;
      this.channel.send(this.codec.image(picture.jpeg));
    } catch (error) { this.channel.close(error); }
  }

  private providerError(error: unknown) {
    const failure = providerFailure(error);
    const { providerCode, eventID } = failure;
    const requestRejected = this.ready && providerCode === "invalid_request_error";
    if (requestRejected && eventID) {
      // The envelope's own event_id identifies the server event. Only the
      // nested ID can identify a client write. A rejected report says
      // nothing about the desktop result or the speech now being heard.
      const report = this.sentReports.get(eventID);
      if (report) return this.settleReport(report, "rejected");
    }
    // An unattributed rejection on an established connection follows the
    // same recovery path as relay close 4400. Invalid setup stays terminal.
    const reason = requestRejected ? "invalid_request" : failure.reason ?? "connection";
    sideDiveDiagnostic("voice.qwen.session.error", { reason, providerCode }, this.channel.diagnosticTrace);
    throw new ModelError(reason);
  }

  private receive(event: RealtimeEvent) {
    if (event.type === "conversation.item.input_audio_transcription.delta" ||
        event.type === "conversation.item.input_audio_transcription.text") {
      if (!this.speaking || !this.speech || !this.options.draft || this.speech.outcome ||
          !this.utterance || event.item_id !== this.utterance ||
          this.transcripts.get(this.utterance) !== this.speech || typeof event.text !== "string" ||
          (event.stash != null && typeof event.stash !== "string")) return;
      // Qwen sends a stable prefix plus a rewritable stash, even for .delta.
      const text = event.text + (event.stash ?? "");
      const draft = this.draft ??= { controller: new AbortController(), text: "", stable: 0, onset: this.activity.revision };
      if (draft.text === text && draft.stable === event.text.length) return;
      // Stabilizing the same words or filling in an earlier clause cannot
      // account for a later burst of speech. Keep the original audio version
      // until this item's text changes. Finals keep their own delivery path.
      if (draft.text !== text) draft.onset = this.activity.revision;
      draft.text = text;
      draft.stable = event.text.length;
      this.publishDraft();
      return;
    }
    if (event.type === "conversation.item.input_audio_transcription.completed" ||
        event.type === "conversation.item.input_audio_transcription.failed") {
      if (typeof event.item_id !== "string") return;
      const item = this.transcripts.get(event.item_id);
      if (!item) return;
      this.transcripts.delete(event.item_id);
      if (item === this.speech) this.sealDraft();
      if (event.type === "conversation.item.input_audio_transcription.completed" &&
          typeof event.transcript === "string" && event.transcript.trim()) item.transcript = event.transcript;
      else item.failed = true;
      settleASR(item);
      this.options.evidence?.(item);
      sideDiveDiagnostic("voice.qwen.transcript", {
        utterance: item.utterance, chars: item.transcript?.length, failed: item.failed, current: item === this.speech,
      }, this.channel.diagnosticTrace);
      // The recognizer can finish a preceding clause after the next
      // speech edge. Re-publish the live hypothesis with that clause,
      // never label the old transcript as a new utterance.
      if (this.preceding.includes(item)) this.publishDraft();
      const pending = this.interpretation;
      if (pending?.response.speech === item) this.interpretReply(pending.response);
      return;
    }
    if (event.type === "conversation.item.created") {
      const item = event.item as { type?: unknown; call_id?: unknown; status?: unknown } | undefined;
      if (item?.type === "function_call_output" && item.status === "completed") {
        const current = this.reportInFlight;
        if (current && current.call === item.call_id) return this.settleReport(current, "acknowledged");
        for (const report of this.sentReports.values()) {
          if (report.call === item.call_id) return this.settleReport(report, "acknowledged");
        }
      }
      return;
    }
    if (event.type === "input_audio_buffer.speech_started") {
      // An interrupted response may still deliver trailing events. Do not
      // stop an already delegated task just because more speech arrived.
      const next = this.parseIdentity(id, event.item_id, event.type);
      if (!this.remember(this.seenUtterances, next)) return;
      this.sealDraft();
      // Hold new actions from the current run until this speech has a
      // structured disposition. Neither raw speech nor a stale terminal
      // event can cancel the task or release a newer utterance's hold.
      const carry = this.transcribing && this.speech && !this.speech.outcome && !this.response?.dispatched &&
        (this.pendingSpeechResponse || this.interpretation || this.response);
      if (carry && this.speech) this.preceding.push(this.speech);
      else this.preceding = [];
      if (this.speech && !this.speech.outcome && (this.pendingSpeechResponse || this.interpretation)) {
        this.speech.outcome = "interrupted";
        this.options.evidence?.(this.speech);
      }
      this.cancelInterpretation();
      this.finishSpeech();
      this.releaseInput = this.options.holdVoiceInput?.();
      this.utteranceStarted = performance.now();
      const speech = this.speech = {
        channel: this.channel.diagnosticTrace, utterance: ++this.utteranceCount, observedAtMs: Date.now(),
        ...(this.options.desktopOwnsTask && !this.preceding.length && { offersScope: true as const }),
        audioStartMs: typeof event.audio_start_ms === "number" ? event.audio_start_ms : undefined,
      };
      if (this.transcribing) {
        this.transcripts.set(next, speech);
        if (this.options.desktopOwnsTask) pendingASR.set(speech, new Set());
      }
      this.options.evidence?.(speech);
      sideDiveDiagnostic("voice.qwen.speech_start", {
        utterance: this.utteranceCount, activeTask: !!this.action, responding: !!this.response, preceding: this.preceding.length,
      }, this.channel.diagnosticTrace);
      this.deferSpeechReports();
      if (this.pendingSpeechResponse && !this.response) {
        sideDiveDiagnostic("voice.qwen.speech_without_response", {
          utterance: this.utteranceCount - 1, activeTask: !!this.action,
        }, this.channel.diagnosticTrace);
      }
      this.pendingSpeechResponse = true;
      this.watchResponse();
      if (this.response) this.recordTurn(this.response, "interrupted");
      this.response = undefined;
      this.spoken = undefined;
      this.awaitingSpeech = false;
      this.speaking = true;
      this.utterance = next;
      // Prepare a picture as soon as the provider detects speech. There
      // is no text to navigate with yet, and no new user message.
      if (this.options.acousticDraft && speech.offersScope && speech.audioStartMs != null && this.transcribing) {
        this.draft = { controller: new AbortController(), text: "", stable: 0, onset: this.activity.revision };
        this.publishDraft();
      }
      return;
    }
    // Later frames can already belong to the next request. Pin the last
    // picture sent for this one without requiring a stop or commit to act.
    if (event.type === "input_audio_buffer.speech_stopped" && this.utterance && event.item_id === this.utterance) {
      if (this.utteranceStarted != null) {
        sideDiveDiagnostic("voice.qwen.speech_end", {
          utterance: this.utteranceCount, elapsedMs: Math.round(performance.now() - this.utteranceStarted),
          activeTask: !!this.action,
        }, this.channel.diagnosticTrace);
        this.utteranceStarted = undefined;
      }
      if (this.speech) {
        this.speech.stoppedAtMs = Date.now();
        if (typeof event.audio_end_ms === "number") this.speech.audioEndMs = event.audio_end_ms;
        this.options.evidence?.(this.speech);
      }
      this.sealDraft();
      this.activity.reset();
      this.audio.clear();
      this.speaking = false;
      this.spoken = { picture: this.picture };
      if (this.speech && this.pendingSpeechResponse && this.transcribing && this.options.interpret) {
        const speech = this.speech;
        const picture = this.spoken.picture;
        // A committed voice item can have ASR but no response.created.
        // Let a fresh model interpret the same item when the wire stalls.
        // Retire that generation before doing so. No provider call ID
        // exists here and no synthetic tool output will be sent.
        clearTimeout(this.waitingForResponse);
        this.waitingForResponse = setTimeout(() => {
          if (!this.ready || this.channel.signal.aborted || this.speech !== speech ||
              !this.pendingSpeechResponse || this.response || speech.outcome) return;
          this.awaitingSpeech = true;
          this.pendingSpeechResponse = false;
          sideDiveDiagnostic("voice.qwen.speech_without_response", {
            utterance: speech.utterance, activeTask: !!this.action, transcribed: !!speech.transcript,
          }, this.channel.diagnosticTrace);
          this.interpretReply({ id: "", utterance: speech.utterance, picture, speech, source: "transcript" });
        }, 3000);
        this.waitingForResponse.unref?.();
      }
      return;
    }
    if (event.type === "response.created") {
      const response = this.parseIdentity(responseID, event.response, event.type);
      if (!this.remember(this.seenResponses, response.id) || this.awaitingSpeech) return;
      if (this.options.interpret && this.speech && (this.speech.outcome || this.interpretation)) return;
      clearTimeout(this.waitingForResponse);
      this.waitingForResponse = undefined;
      this.sealDraft();
      if (this.speaking) this.audio.clear();
      this.speaking = false;
      this.pendingSpeechResponse = false;
      sideDiveDiagnostic("voice.qwen.response", {
        utterance: this.utteranceCount, responseID: wireResponseID(response.id), activeTask: !!this.action,
      }, this.channel.diagnosticTrace);
      if (this.response) this.recordTurn(this.response, "superseded");
      this.response = { id: response.id, utterance: this.utteranceCount,
        speech: this.speech?.outcome || this.interpretation ? undefined : this.speech,
        picture: this.spoken ? this.spoken.picture : this.picture };
      this.watchResponse(this.response);
      return;
    }
    const current = this.response;
    if (event.type === "response.done" && (current || this.reports.size)) {
      const response = this.parseIdentity(responseID, event.response, event.type);
      const result = event.response as { status?: unknown; output?: unknown; status_details?: { error?: unknown } };
      if (response.id === current?.id) {
        this.watchResponse();
        this.response = undefined;
        if (current.statusQuery && result.status === "completed" && this.options.status) {
          const report = this.reports.get(current.id);
          if (report) {
            if (current.control === "smalltalk") {
              this.options.reply(current.text!);
              report.output = "Social reply delivered.";
            } else if (current.control === "attention") {
              report.output = this.options.status(true);
            } else if (current.control === "ignore") {
              report.output = "No desktop request.";
            } else {
              const output = current.control ? this.options.control!(current.control) : this.options.status();
              report.output = output;
            }
          }
        }
      }
      this.completeReport(response.id, result.status === "completed");
      if (response.id !== current?.id) return;
      this.flushReports();
      if (result.status === "completed") {
        if (current.item) {
          if (!current.dispatched) return this.rejectTurn(current, "missing_arguments", "incomplete");
          this.finishSpeech();
          this.recordTurn(current, current.control ?? (current.statusQuery ? "status" : "delegate"));
          return;
        }
        if (Array.isArray(result.output) && result.output.length) {
          const output = result.output;
          if (output.some(item => item?.type === "function_call"))
            return this.rejectTurn(current, "function_identity_invalid");
          if (!current.text && output.length === 1) {
            current.text = finalText(output[0]);
            if (current.text) current.source = "response";
          }
        }
        if (current.speech && this.transcribing && this.options.interpret)
          return this.interpretReply(current);
        this.finishSpeech();
        this.recordTurn(current, current.text ? "reply" : "empty");
        if (current.text) this.options.reply(current.text);
      } else if (result.status === "cancelled" || result.status === "canceled") {
        this.finishSpeech();
        this.recordTurn(current, "cancelled");
        // Provider VAD can cancel generated output without a new user command.
        // A validated desktop delegate has its own cancellation lifetime.
        return;
      } else {
        const { reason, providerCode } = providerFailure(result.status_details?.error);
        if (result.status === "failed") {
          this.rejectTurn(current, "terminal_failed", reason ?? "connection", providerCode);
        } else if (result.status === "incomplete") {
          this.rejectTurn(current, "terminal_incomplete", reason ?? "incomplete", providerCode);
        } else {
          this.rejectTurn(current, result.status == null ? "terminal_status_missing" : "terminal_status_unrecognized");
        }
      }
      return;
    }
    if (!current) return;
    if (event.response_id !== current.id) return;
    this.responseProgress?.refresh();
    if (event.type === "response.output_item.done" && !current.item && !current.text) {
      const text = finalText(event.item);
      if (text) { current.text = text; current.source = "item"; }
      return;
    }
    if ((event.type === "response.text.done" || event.type === "response.output_text.done") && !current.item) {
      const parsed = replyText.safeParse(event.text);
      if (!parsed.success) return this.rejectTurn(current, "text_invalid");
      const text = parsed.data.trim();
      if (text) { current.text = text; current.source = "text"; }
      return;
    }
    if (event.type === "response.output_item.added") {
      if ((event.item as { type?: string } | undefined)?.type !== "function_call") return;
      if (current.item) return this.rejectTurn(current, "duplicate_function");
      const parsed = functionItem.safeParse(event.item);
      if (!parsed.success) return this.rejectTurn(current, "function_item_invalid");
      current.item = parsed.data;
      sideDiveDiagnostic("voice.qwen.tool_start", {
        utterance: current.utterance, responseID: wireResponseID(current.id),
      }, this.channel.diagnosticTrace);
      return;
    }
    // A fragment is useful for timing only. Never parse partial arguments
    // or treat an unfinished tool as an instruction.
    if (event.type === "response.function_call_arguments.delta" && current.item &&
        !current.argumentsStarted && event.item_id === current.item.id && event.call_id === current.item.call_id) {
      current.argumentsStarted = true;
      sideDiveDiagnostic("voice.qwen.arguments_start", {
        utterance: current.utterance, responseID: wireResponseID(current.id),
      }, this.channel.diagnosticTrace);
      return;
    }
    if (event.type !== "response.function_call_arguments.done" || current.dispatched) return;
    const item = current.item;
    if (!item || event.item_id !== item.id || event.name !== item.name ||
        event.call_id !== item.call_id)
      return this.rejectTurn(current, "function_identity_invalid");
    if (typeof event.arguments !== "string")
      return this.rejectTurn(current, "function_arguments_invalid");
    let body: unknown;
    try { body = JSON.parse(event.arguments); }
    catch { return this.rejectTurn(current, "function_arguments_invalid"); }
    const parsed = request.safeParse(body);
    if (!parsed.success) return this.rejectTurn(current, "function_arguments_invalid");
    if ("singleInput" in parsed.data && !this.options.desktopOwnsTask)
      return this.rejectTurn(current, "function_arguments_invalid");
    const mode = parsed.data.mode ?? "request";
    if ((mode === "smalltalk") !== (parsed.data.reply != null))
      return this.rejectTurn(current, "function_arguments_invalid");
    if (mode !== "request") {
      if (!this.options.status || (mode === "attention" && !this.options.desktopOwnsTask) ||
          (mode !== "status" && !this.options.control))
        return this.rejectTurn(current, "function_arguments_invalid");
      if (!this.remember(this.seenCalls, item.call_id)) return;
      if (current.speech) {
        current.speech.withdrawn = true;
        settleASR(current.speech);
        this.options.evidence?.(current.speech);
      }
      if (mode !== "status") current.control = mode;
      if (mode === "smalltalk") current.text = parsed.data.reply;
      current.statusQuery = true;
      current.dispatched = true;
      this.reports.set(current.id, { call: item.call_id, ordinal: this.seenCalls.size, status: true });
      return;
    }
    current.dispatched = true;
    const speech = current.speech;
    const input = pointerScope.safeParse(parsed.data.singleInput).data;
    let question = parsed.data.question;
    if (speech?.offersScope && speech === this.speech && this.options.desktopOwnsTask &&
        parsed.data.mode === "request" && input && input !== "other" && !this.preceding.length &&
        !speech.failed && !speech.withdrawn && !speech.outcome && speech.stoppedAtMs != null &&
        (speech.transcript === question || speech.transcript === question + "。")) {
      // The ASR may add a sentence terminator omitted by the tool. Keep
      // the entire transcript downstream. No other edits are equivalent.
      question = speech.transcript;
      speech.singleInput = input;
    }
    if (speech?.offersScope) sideDiveDiagnostic("voice.delegate.scope", { utterance: speech.utterance,
      singleInput: input, adopted: !!speech.singleInput }, this.channel.diagnosticTrace);
    this.dispatch(current, item.call_id, question);
    this.finishSpeech();
  }

  private recordTurn(response: Response<Picture>, outcome: "reply" | "empty" | "cancelled" | "interrupted"
    | "superseded" | "delegate" | "status" | "attention" | "rejected" | "ignore" | "smalltalk" | VoiceControl) {
    if (response.speech) {
      response.speech.outcome = outcome;
      this.options.evidence?.(response.speech);
    }
    sideDiveDiagnostic("voice.qwen.turn.result", {
      responseID: wireResponseID(response.id), utterance: response.utterance, outcome,
      source: response.source, chars: response.text?.length, activeTask: !!this.action,
    }, this.channel.diagnosticTrace);
  }

  private abortAction(response: Response<Picture>) {
    if (this.action?.response === response) this.action.controller.abort();
  }

  private parseIdentity<T>(schema: z.ZodType<T>, value: unknown, eventType: IdentityEvent): T {
    const result = schema.safeParse(value);
    if (result.success) return result.data;
    const issue = result.error.issues[0];
    const key = issue?.path[0];
    sideDiveDiagnostic("voice.qwen.session.format", {
      eventType,
      fault: eventType === "input_audio_buffer.speech_started" ? "utterance_id"
        : key === "id" ? "id" : key === "model" ? "model" : "shape",
      validation: issue?.code,
    }, this.channel.diagnosticTrace);
    throw new ModelError("format");
  }

  private rejectTurn(response: Response<Picture>, fault: "terminal_failed" | "terminal_incomplete"
    | "terminal_status_missing" | "terminal_status_unrecognized" | "text_invalid" | "duplicate_function"
    | "function_item_invalid" | "function_identity_invalid" | "function_arguments_invalid" | "missing_arguments",
    reason: QwenTurnFailure = "format", providerCode?: string) {
    this.watchResponse();
    this.response = undefined;
    this.spoken = undefined;
    // Do not accept late packets or a continuation from the rejected turn.
    // A new utterance requires a new, validated provider speech boundary.
    this.awaitingSpeech = true;
    // A failed tool envelope contains no trustworthy instruction. If this
    // utterance never dispatched, its own authenticated audio transcript
    // can still receive a fresh decision. Do not retry a dispatched call,
    // a mismatched identity, a cancelled turn or a provider denial.
    if (this.transcribing && this.options.interpret && response.speech && response.speech === this.speech &&
        !response.speech.outcome && !response.dispatched && !providerCode &&
        (fault === "missing_arguments" || fault === "function_arguments_invalid" ||
          (fault === "terminal_incomplete" && reason === "incomplete"))) {
      this.pendingSpeechResponse = false;
      sideDiveDiagnostic("voice.qwen.turn.reinterpreted", { fault, utterance: response.utterance,
        responseID: wireResponseID(response.id) }, this.channel.diagnosticTrace);
      return this.interpretReply(response);
    }
    this.finishSpeech(true);
    this.abortAction(response);
    this.recordTurn(response, "rejected");
    sideDiveDiagnostic("voice.qwen.turn.rejected", { fault, reason, providerCode,
      responseID: wireResponseID(response.id), dispatched: !!response.dispatched }, this.channel.diagnosticTrace);
    this.options.turnFailed?.(reason);
  }

  private remember(seen: Set<string>, key: string) {
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }

  private settleReport(report: SentReport, outcome: "acknowledged" | "rejected") {
    if (report.settled) return;
    report.settled = true;
    this.logReport(report, outcome);
    if (report !== this.reportInFlight) return;
    this.reportInFlight = undefined;
    this.flushReports();
  }

  private logReport(report: ToolReport, outcome: "discarded" | "deferred" | "sent" | "acknowledged" | "rejected",
    reason?: "speech_started" | "superseded" | "response_unconfirmed") {
    sideDiveDiagnostic("voice.qwen.tool.result", {
      ordinal: report.ordinal, outcome, waiting: this.reports.size, reason,
    }, this.channel.diagnosticTrace);
  }

  private deferSpeechReports() {
    // A VAD edge interrupts the spoken response, not completed function
    // calls. Hold results until we know if this is a status check, a
    // conversational aside, or an actual replacement.
    for (const [id, report] of this.reports) {
      if (report.completed && !report.status) {
        report.deferred = true;
        this.logReport(report, "deferred", "speech_started");
      } else {
        this.reports.delete(id);
        this.logReport(report, "discarded", "response_unconfirmed");
      }
    }
    // Already sent. Never resend even if an acknowledgement is lost.
    this.reportInFlight = undefined;
  }

  private completeReport(id: string, completed: boolean) {
    const report = this.reports.get(id);
    if (!report || report.completed != null) return;
    if (completed) {
      // A later completed response must not let an orphaned, unconfirmed
      // response block the queue indefinitely. Known completed calls still
      // keep their FIFO order and always use their original call ID.
      for (const earlier of this.reports.values()) {
        if (earlier === report) break;
        earlier.completed ??= false;
      }
    }
    report.completed = completed;
    this.flushReports();
  }

  private flushReports() {
    if (!this.ready || this.channel.signal.aborted || this.speaking || this.interpretation || this.pendingSpeechResponse ||
        this.response || this.reportInFlight ||
        this.waitingForClose()) return;
    for (const [id, report] of this.reports) {
      // The current status call must not wait for a running earlier task.
      if (report.deferred && (report.output == null || [...this.reports.values()].some(item => item.status))) continue;
      if (report.completed == null || (report.completed && report.output == null)) return;
      this.reports.delete(id);
      if (!report.completed || report.output == null) {
        this.logReport(report, "discarded", "response_unconfirmed");
        continue;
      }
      const eventID = randomUUID();
      const sent = this.reportInFlight = { call: report.call, ordinal: report.ordinal };
      this.sentReports.set(eventID, sent);
      // Bound late/duplicate correlation independently of conversation length.
      if (this.sentReports.size > recentReportLimit) this.sentReports.delete(this.sentReports.keys().next().value!);
      this.logReport(report, "sent");
      this.channel.send({ type: "conversation.item.create", item: {
        type: "function_call_output", call_id: report.call, output: report.output,
      } }, eventID);
      return;
    }
  }

  private cancelInterpretation() {
    const pending = this.interpretation;
    this.interpretation = undefined;
    clearTimeout(pending?.timeout);
    pending?.controller.abort();
  }

  // A provider can answer directly even when tools were requested. The
  // assistant's answer is never a user instruction. Only the transcript of
  // this exact item can go to a fresh, read-only model decision.
  private interpretReply(response: Response<Picture>) {
    const item = response.speech;
    if (!item || item !== this.speech || item.outcome || !this.options.interpret) return;
    this.cancelInterpretation();
    const controller = new AbortController();
    const pending = { controller, response, timeout: undefined as NodeJS.Timeout | undefined };
    this.interpretation = pending;
    const current = () => this.interpretation === pending && this.ready &&
      !this.channel.signal.aborted && this.speech === item;
    const failed = () => {
      if (!current()) return;
      this.cancelInterpretation();
      this.finishSpeech(true);
      this.recordTurn(response, "rejected");
      this.options.turnFailed?.("incomplete");
    };
    if (!item.transcript) {
      if (item.failed) return failed();
      // ASR and response completion can arrive in either order. Never
      // substitute a neighbouring transcript if this provider event is lost.
      pending.timeout = setTimeout(failed, 12000);
      pending.timeout.unref?.();
      return;
    }
    const text = item.transcript;
    const fragments = speechFragments(this.preceding);
    const decision = fragments ? this.options.interpret(text, controller.signal, fragments)
      : this.options.interpret(text, controller.signal);
    void decision.then(result => {
      if (!current()) return;
      const mode = result.mode;
      sideDiveDiagnostic("voice.qwen.interpretation", {
        utterance: item.utterance, outcome: mode, chars: text.length,
      }, this.channel.diagnosticTrace);
      this.recordTurn(response, mode === "request" ? "delegate" : mode);
      if (mode === "request") this.dispatch(response, undefined, text);
      else if (mode === "status") this.options.status?.();
      else if (mode === "attention") this.options.status?.(true);
      else if (mode === "smalltalk") this.options.reply(result.reply);
      else if (mode !== "ignore") this.options.control?.(mode);
      this.interpretation = undefined;
      this.finishSpeech();
      this.flushReports();
    }).catch(failed);
  }

  private dispatch(response: Response<Picture>, call: string | undefined, question: string) {
    if (call && !this.remember(this.seenCalls, call)) return;
    for (const [id, report] of this.reports) {
      if (!report.deferred) continue;
      this.reports.delete(id);
      this.logReport(report, "discarded", "superseded");
    }
    const previous = this.action;
    if (previous) {
      const stale = this.reports.get(previous.response.id);
      if (stale) {
        this.reports.delete(previous.response.id);
        this.logReport(stale, "discarded", "superseded");
      }
      if (!this.options.desktopOwnsTask) previous.controller.abort("superseded");
    }
    const controller = new AbortController();
    const report: ToolReport | undefined = call ? { call, ordinal: this.seenCalls.size } : undefined;
    if (report) {
      if (this.options.acknowledgeDelegation)
        report.output = "Request handed to the desktop. Outcome pending. Use status for progress.";
      this.reports.set(response.id, report);
    }
    const active = this.action = { response, controller };
    this.running.add(active);
    const run = async () => {
      let output: string;
      try {
        output = response.speech && this.preceding.length
          ? await this.options.delegate(question, response.picture, controller.signal, response.speech, this.preceding)
          : await this.options.delegate(question, response.picture, controller.signal, response.speech);
      }
      catch { output = "The action could not be completed."; }
      if (this.options.acknowledgeDelegation || !report || controller.signal.aborted ||
          this.channel.signal.aborted || !this.reports.has(response.id)) return;
      // The execution session already displayed the answer. Add its result
      // to Qwen's conversation without requesting another spoken turn.
      report.output = output ? output : "The request ended without a confirmed result.";
      this.flushReports();
    };
    void run().catch(error => this.channel.close(error)).finally(() => {
      this.running.delete(active);
      if (this.action === active) this.action = Array.from(this.running).at(-1);
    });
    this.flushReports();
  }

  close() {
    this.closing = true;
    this.audio.clear();
    this.channel.close();
  }
}
