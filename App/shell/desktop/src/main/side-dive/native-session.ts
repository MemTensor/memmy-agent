import { NATIVE_REALTIME_PROTOCOL } from "../model-platform/profile.js";
import { VoiceActivity } from "../model-platform/voice-energy.js";
import { realtimeRejection } from "../model-platform/error.js";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { WebSocket } from "ws";
import type { RealtimeConnection } from "../model-platform/managed-model.js";
import { ModelError, type Request, type StreamItem } from "./model-protocol.js";
import type { DuplexFailure } from "./live-input.js";
import type { SideDiveSession } from "./session.js";
import type { desktopVision, DesktopObservation } from "./desktop-vision.js";
import type { DispatchObserved } from "./display-input.js";
import type { DisplayCommand } from "./display-command.js";
import type { CanvasResult } from "./canvas-protocol.js";
import { sameVideoDesktop } from "./desktop-picture.js";
import { progressPosition, replyPicture } from "./reply-picture.js";
import { NativeCommands, oldestCaptureAgeMs } from "./native-commands.js";
import { NativeContext, type NativeContextStream } from "./native-context.js";
import type { MemoryWriter } from "./memory.js";
import { NetworkQuality } from "./network-quality.js";
import { NativePeer } from "./native-peer.js";
import { applicationName } from "./display-application.js";
import type { ApplicationResult } from "./memory-evidence.js";
import { RecallHistory, RealtimeMemory, recallRequest, type RealtimeMemoryPort } from "./realtime-memory.js";
import { controlCounts, NativeObservation } from "./native-observation.js";
import { NativeVoiceWork, sameWorkDesktop } from "./native-work.js";
import { inputConflicts, inputScope, type InputKind } from "./input-boundary.js";
import { VoiceLink, type SpeechBreak } from "./voice-link.js";
import { shortEndpointMs } from "./voice-buffer.js";
import { sideDiveDiagnostic, sideDiveErrorFields } from "./diagnostics.js";

function combinedRequest(args: unknown) {
  if (!args || typeof args !== "object" || Array.isArray(args) || !("name" in args) || "mode" in args ||
      ("progress" in args && typeof args.progress !== "string")) return;
  const { name, ...fields } = args;
  const app = applicationName.safeParse(name);
  const request = recallRequest(fields);
  if (app.success && request) return { name: app.data, request };
}

type NativeReceipt = boolean | CanvasResult | { dragReleasedAt: number };
type Sample = ReturnType<typeof desktopVision>["sample"];
type Peer = Pick<NativePeer, "offer" | "answer" | "image" | "audio" | "send" | "poll" | "close"> &
  Partial<Pick<NativePeer, "history" | "pauseMedia" | "transportStats">>;
type Entry = NonNullable<ReturnType<NativeCommands["take"]>>;

// DirectAudioDevice allows 9,600 pending frames at 48 kHz. Express the
// same 200 ms budget in the mono PCM16 format arriving from our panel.
const audioBudgetBytes = 200 * 16 * 2;

class CaptureUnavailable extends Error {}

// The error message from a schema validator may contain user content.
// Only report fixed categories from the ordered command decoder.
function batchIssue(error: unknown) {
  if (error instanceof ModelError) return error.reason;
  if (!(error instanceof Error)) return "unknown";
  switch (error.message) {
    case "Unexpected batch sequence": return "sequence";
    case "Stream stopped": return "stopped";
    case "Invalid picture point": return "outside_picture";
    case "Overlapping typing command": return "typing_overlap";
    case "Command before typing completed": return "typing_incomplete";
    case "Invalid typing delta": return "typing_delta";
    case "Changed typing prefix": return "typing_prefix";
    case "Inconsistent command": case "Changed command type": return "type_change";
    case "Missing begin": case "Duplicate begin": return "begin";
    case "Unfinished gesture": case "Expected release": case "Use release before another operation":
    case "Key already down": case "Modifier already held": case "No action before release": return "gesture";
    case "Ambiguous press": case "Expected one physical key": case "Expected a main key": return "key";
    case "Invalid drag path": case "Duplicate pause at drag point": case "Missing drag target":
    case "Missing pointer action": case "Incomplete drag": return "drag";
    case "No current cursor": return "cursor";
    case "Invalid point delta": case "Changed ink path": return "points";
    default: return error.name === "ZodError" ? "schema" : "other";
  }
}

// The provider can reject a live session over the data channel. A new
// grant cannot clear an explicit usage limit or permission rejection.
// Signaling throttles and transport closures still use VoiceLink backoff.
export function nativeFailure(error?: { code?: unknown; type?: unknown }) {
  for (const code of [error?.code, error?.type]) {
    switch (code) {
      case "rate_limit_exceeded":
      case "insufficient_quota":
      case "model_budget_exceeded":
        return new ModelError("limit");
      case "invalid_api_key":
      case "authentication_error":
      case "authorization_error":
      case "permission_denied":
        return new ModelError("authorization");
    }
  }
  // A rejected snapshot cannot be fixed by reconnecting with that same
  // snapshot forever, or by silently starting a different conversation.
  switch (error?.code) {
    case "history_unavailable":
    case "history_writer_fenced":
    case "history_already_started":
    case "history_checkpoint_failed":
    case "state_resync_required":
      return new ModelError("history");
  }
  return new ModelError("connection");
}

// Only retry observation. A missing sample is never substituted with old
// pixels and cannot authorize the delivery of an input.
async function freshPicture(sample: Sample, current: () => boolean) {
  for (let attempt = 0; attempt < 6 && current(); attempt++) {
    if (attempt) await delay(100);
    if (!current()) return;
    const view = await sample();
    if (view?.current() && current()) {
      if (attempt) sideDiveDiagnostic("native.capture_recovered", { retries: attempt });
      return view;
    }
  }
  if (current()) throw new CaptureUnavailable();
}

// A single WebRTC peer is never transferred to another panel or employee.
// The authenticated signaling socket stays open for revocation. Neither
// endpoint nor key is exposed to Chromium.
class NativeChannel {
  readonly life = new AbortController();
  private socket?: WebSocket;
  private ready = false;
  private openApp = false;
  private readonly recall?: RealtimeMemory;
  private recallEnabled = false;
  private combinedEnabled = false;
  private readonly applications = new Map<string, {
    resolve: (result?: ApplicationResult) => void;
  }>();
  private lastPoll = 0;
  private observation?: NativeObservation;
  private readonly pendingWrites = new Map<symbol, number>();
  private lastStats?: { audioPackets?: number; videoFrames?: number };
  private closeReason?: string;
  private maxPollGap = 0;
  private maxPollMs = 0;
  private lastTransport = 0;
  private readonly quality = new NetworkQuality();

  private reportQuality(change: ReturnType<NetworkQuality["sample" | "end"]>) {
    if (!change) return;
    this.recall?.trace("network_quality", { diskOnly: true, metrics: change });
    this.recall?.feedback("network_quality", { reason: change.action });
  }
  private lastControlLog = 0;
  private disconnected = false;
  private admitted = false;
  private continuing = false;
  private pendingAudioBytes = 0;
  private betweenTurns = true;
  private mediaEpoch = 0;
  private paused = false;
  private needsFrame = false;
  private readonly onset = new VoiceActivity();
  private takeover?: "speaking" | "quiet";
  private draining = false;
  private pendingText?: string;
  private failure?: ModelError;
  private commands?: NativeCommands;
  private last?: DesktopObservation;
  private publishing: Promise<void> = Promise.resolve();
  private offered?: Entry;
  private interruptedTask?: number;
  private lastInput?: InputKind;
  private confirmedUnsent?: Entry;
  private received = 0;
  private idle = false;
  private settingUp = true;
  private active = false;
  private notifying = false;
  private readonly peer: Peer;
  private stream?: NativeContextStream;
  private sessionID?: string;
  constructor(
    private connection: RealtimeConnection,
    private sample: Sample,
    make: () => Peer,
    private context: NativeContext,
    private voice?: {
      work: NativeVoiceWork;
      history: RecallHistory;
      canContinue(offered: boolean): boolean;
      current(): boolean;
      writable(): void;
      dispatch(signal: AbortSignal): Promise<void>;
      failed(error: unknown, interrupted?: SpeechBreak): void;
      renew(): void;
    },
    memory?: RealtimeMemoryPort,
  ) {
    this.peer = make();
    if (memory && connection.negotiate) this.recall = new RealtimeMemory(memory, this.life.signal, voice?.history);
  }
  private check() {
    if (this.failure) throw this.failure;
    if (this.life.signal.aborted || !this.connection.current() || this.voice?.current() === false)
      throw new ModelError("connection");
  }
  get connected() { return this.ready && !this.life.signal.aborted; }
  get speechActive() { return this.onset.active || this.onset.rising; }
  get speechQuietMs() { return this.onset.quiet; }
  get pausedForDraft() { return this.paused; }
  pauseForDraft() {
    // An empty action queue alone is insufficient. The provider may still
    // be planning a reply, or the host may be checking an input target.
    if (!this.voice || !this.peer.pauseMedia || !this.connected || this.disconnected || this.paused ||
        !this.betweenTurns || this.active || this.notifying || this.offered || this.pendingText ||
        this.pendingAudioBytes || this.onset.active || this.onset.rising || this.draining ||
        !this.commands?.complete || this.commands.ended || this.commands.available || this.commands.awaitingBoundary)
      return;
    const epoch = ++this.mediaEpoch;
    this.paused = this.needsFrame = true;
    this.revokeInput();
    void this.peer.pauseMedia().catch(error => this.close(error));
    sideDiveDiagnostic("native.composer_paused");
    return () => {
      if (!this.paused || epoch !== this.mediaEpoch || !this.connected || this.disconnected ||
          !this.connection.current() || !this.voice?.current()) return false;
      this.paused = false;
      this.commands!.resumeAfterTakeover();
      this.takeover = undefined;
      sideDiveDiagnostic("native.composer_resumed");
      return true;
    };
  }
  close(error?: unknown) {
    if (this.life.signal.aborted) return;
    this.reportQuality(this.quality.end(performance.now()));
    this.observation?.ended();
    this.recall?.trace(error ? "peer_error" : "peer_closed", {
      reason: this.closeReason ?? (error instanceof ModelError ? error.reason : error ? "failure" : "closed"),
      metrics: { ...this.recallState(), pendingWrites: this.pendingWrites.size, disconnected: Number(this.disconnected) },
    });
    // Pending computer actions say nothing about lost speech. The new
    // peer restores the committed conversation and can ask for context
    // itself. Prompt locally only when microphone audio was cut off.
    const interrupted = this.speechActive ? "speaking" : undefined;
    if (error) {
      this.failure = error instanceof ModelError ? error : new ModelError("connection");
      sideDiveDiagnostic("native.failed", {
        ...sideDiveErrorFields(error), capture: error instanceof CaptureUnavailable, starting: this.settingUp,
        audio: !!this.voice, outstanding: !!this.offered, speaking: this.speechActive,
        waiting: this.commands?.available, complete: this.commands?.complete,
      });
    }
    if (this.voice && !this.settingUp && error) {
      const eligible = !this.pendingWrites.size && this.stream && (this.admitted || this.continuing) && !interrupted &&
        !this.commands?.needsPicture && this.sameTask &&
        !this.paused && !this.takeover && !this.pendingText && !this.draining &&
        this.voice.canContinue(!!this.offered && this.offered !== this.confirmedUnsent);
      this.voice.work.suspend(eligible ? this.last : undefined);
    }
    this.life.abort();
    this.withdrawApplications();
    this.stream?.close();
    this.stream = undefined;
    this.socket?.terminate();
    this.peer.close();
    this.last = undefined;
    this.commands = undefined;
    this.offered = undefined;
    // Do not let a transport retry start desktop capture during an edit.
    // The composer will obtain a new lease on exit. A provider rejection
    // still closes the microphone immediately.
    if (this.paused && this.failure && ["connection", "timeout", "throttled"].includes(this.failure.reason)) return;
    if (error && !this.settingUp) this.voice?.failed(error, interrupted);
  }
  private async negotiate(sdp: string) {
    const signal = this.life.signal;
    if (this.connection.negotiate) {
      this.check();
      const stream = this.stream = this.context.open(async packet => {
        this.check();
        if (Buffer.isBuffer(packet)) {
          if (!this.peer.history) throw new ModelError("format");
          await this.peer.history(packet);
        } else await this.peer.send(packet);
      }, error => this.close(error));
      this.recall?.trace("registering");
      const offer = this.recall && this.last ? { ...stream.offer, replyPicture: replyPicture(this.last.layout) } : stream.offer;
      const answer = await this.connection.negotiate(sdp, signal, offer);
      this.check();
      this.sessionID = answer.sessionID;
      await this.peer.answer(answer.sdp);
      return;
    }
    const socket = (this.socket = await this.connection.open(signal));
    if (signal.aborted) {
      socket.terminate();
      throw new ModelError("connection");
    }
    const answer = await new Promise<string>((resolve, reject) => {
      const fail = (error = new ModelError("connection")) => {
        reject(error);
        this.close(error);
      };
      socket.once("close", code => {
        if (!signal.aborted) sideDiveDiagnostic("native.signaling_close", { code, starting: this.settingUp });
        fail(realtimeRejection(code) ?? new ModelError(code === 1008 ? "authorization" : "connection"));
      });
      socket.once("error", () => fail());
      socket.once("message", (raw, binary) => {
        try {
          const packet = JSON.parse(raw.toString());
          if (
            binary ||
            packet?.type !== "skydive.answer" ||
            typeof packet.sdp !== "string" ||
            packet.sdp.length > 98304
          )
            return fail();
          resolve(packet.sdp);
        } catch {
          fail();
        }
      });
      socket.resume();
      socket.send(JSON.stringify({ type: "skydive.offer", sdp }));
    });
    this.check();
    await this.peer.answer(answer);
  }
  async start(first: DesktopObservation, request?: Request) {
    const timer = setTimeout(() => this.close(new ModelError("timeout")), 25000);
    try {
      this.check();
      this.commands = new NativeCommands(first, !!this.recall);
      const sdp = await this.peer.offer(first.layout.size);
      await this.picture(first);
      await this.negotiate(sdp);
      while (!this.ready) {
        this.check();
        await this.read();
        if (!this.ready) await delay(25);
      }
      this.settingUp = false;
      if (this.voice && this.recall) {
        this.observation = new NativeObservation(({ stage, ...detail }) => this.recall?.trace(stage, {
          ...detail, diskOnly: true, metrics: { ...this.recallState(), ...detail.metrics },
        }));
        this.observation.progress(this.last);
        const monitor = setInterval(() => this.observeWait(), 250);
        monitor.unref();
        this.life.signal.addEventListener("abort", () => clearInterval(monitor), { once: true });
      }
      if (request) await this.append(request, this.life.signal);
      sideDiveDiagnostic("native.connected", { audio: !!this.voice }, request?.submissionID);
      void this.pump().catch((e) => this.close(e));
    } catch (error) {
      this.close(error);
      throw this.failure ?? new ModelError("connection");
    } finally {
      clearTimeout(timer);
    }
  }
  async append(request: Request, signal: AbortSignal) {
    this.check();
    if (!this.ready || this.paused || this.pendingText) throw new ModelError("connection");
    this.recall?.typed(request.submissionID);
    this.interruptedTask = undefined;
    this.recall?.trace("typing");
    this.active = true;
    this.betweenTurns = false;
    // Publish actual pixels before asking for coordinates. The channel
    // may also own the microphone, but there is only one state writer.
    if (this.voice && request.desktop) await this.picture(request.desktop);
    await delay(650, undefined, { signal });
    this.check();
    const event_id = (this.pendingText = randomUUID());
    const instructions = request.preferences.instructions.trim();
    this.context.submitted(request.submissionID, request.instruction);
    await this.peer.send({
      type: "input.text.append",
      event_id,
      source: "typed",
      submission_id: request.submissionID,
      text: instructions ? instructions + "\n" + request.instruction : request.instruction,
    });
    this.recall?.trace("input_sent");
  }
  // The background sampler and the action loop share a video track.
  // Never let an older JPEG finish decoding over a more recent picture.
  private picture(view: DesktopObservation, refresh = false) {
    const epoch = this.mediaEpoch;
    const result = this.publishing.then(() => this.publish(view, refresh, epoch));
    this.publishing = result.catch(() => {});
    return result;
  }
  private async publish(view: DesktopObservation, refresh: boolean, epoch: number) {
    this.check();
    if (this.paused || epoch !== this.mediaEpoch) return;
    if (this.last && !view.current()) return; // Re-sample after the handoff.
    if (this.last && !sameVideoDesktop(this.last.layout, view.layout)) {
      sideDiveDiagnostic("native.desktop_changed", { previous: this.last.layout.activeDisplayID,
        active: view.layout.activeDisplayID, displays: view.layout.displays.length });
      // A changed raster always retires this command queue. Only a clean,
      // idle replacement on the same physical desktop can keep the task.
      if (this.recall && this.voice?.work.single && this.ready && !this.active && !this.notifying &&
          !this.offered && !this.betweenTurns && !this.speechActive && !this.pendingAudioBytes &&
          this.commands?.complete && !this.commands.available && !this.commands.ended && !this.commands.awaitingBoundary &&
          !this.recall.pendingCount && !this.applications.size && sameWorkDesktop(this.last.layout, view.layout) &&
          view.boundary?.inputRevision != null && view.boundary.inputRevision === this.last.boundary?.inputRevision &&
          view.boundary.keysDown === false && view.boundary.buttonsDown === false) {
        this.closeReason = "video_grid_replaced";
        return this.close(new ModelError("connection"));
      }
      if (this.voice) return this.retireUnfinished("desktop_changed");
      throw new ModelError("connection");
    }
    if (this.last && view.layout.captureTime < this.last.layout.captureTime) return;
    this.commands!.check(view);
    if (!this.last || this.last.layout.generation !== view.layout.generation) {
      const { layout } = view;
      sideDiveDiagnostic("native.desktop", { generation: layout.generation, topology: layout.topology,
        active: layout.activeDisplayID, width: layout.size[0], height: layout.size[1], displays: layout.displays.length });
    }
    const sentAt = Date.now();
    const send = this.needsFrame || refresh || this.commands!.needsPicture || view.image !== this.last?.image;
    if (send) await this.peer.image(view.image);
    this.check();
    if (this.paused || epoch !== this.mediaEpoch) return;
    this.needsFrame = false;
    this.last = view;
    if (send) this.commands!.published(view, sentAt);
    if (this.continuing && !this.voice!.work.unchanged(view, "following")) this.revokeInput();
    // A cancelled reservation has no planner left to drain a fragmented tail.
    if (this.draining && !this.active && !this.offered) {
      const expired = this.commands!.expired(view);
      this.draining = this.commands!.awaitingBoundary;
      if (expired) {
        const count = await this.decline(expired);
        sideDiveDiagnostic("native.expired", { count, reason: expired.reason });
      }
      this.notify();
    }
  }
  audio(pcm: Buffer) {
    this.check();
    if (this.paused || !this.voice || !pcm.length || pcm.length % 2) return;
    // false leaves this packet on the lease, before any onset processing.
    if (this.pendingAudioBytes + pcm.length > audioBudgetBytes) return false;
    const speaking = this.onset.active;
    this.onset.sample(pcm, false);
    if (!speaking && this.onset.active) {
      this.interruptedTask = undefined;
      this.recall?.trace("voice");
    }
    if (this.onset.quiet >= shortEndpointMs) {
      // This is a local silence estimate. It does not end the server's task.
      if (this.onset.active) this.recall?.trace("voice_quiet", {
        diskOnly: true, metrics: { quietMs: this.onset.quiet },
      });
      this.onset.reset();
      if (this.takeover) this.takeover = "quiet";
    }
    // Input cancellation only withdraws desktop actions. Keep the same
    // microphone and send the complete conversation, including corrections.
    if (this.onset.active && this.takeover !== "speaking") {
      if (this.takeover === "quiet") this.commands!.resumeAfterTakeover();
      this.takeover = undefined;
      this.admitted = true;
      this.continuing = false;
      this.betweenTurns = false;
    }
    this.pendingAudioBytes += pcm.length;
    void this.peer.audio(pcm).then(() => {
      this.pendingAudioBytes -= pcm.length;
      if (!this.life.signal.aborted) this.voice?.writable();
    }).catch((e) => this.close(e));
  }
  private async read() {
    const poll = performance.now();
    const { failed, failure, disconnected, grid, queuedMs, bufferedAmount, messages } = await this.peer.poll();
    const received = performance.now();
    if (this.recall) {
      this.maxPollGap = Math.max(this.maxPollGap, this.lastPoll ? poll - this.lastPoll : 0);
      this.lastPoll = poll;
      this.maxPollMs = Math.max(this.maxPollMs, received - poll);
      if (this.ready && this.peer.transportStats && received - this.lastTransport > 2000) {
        this.lastTransport = received;
        void this.peer.transportStats().then(stats => {
          if (this.life.signal.aborted || this.lastTransport !== received) return;
          this.reportQuality(this.quality.sample(stats, received));
          const previous = this.lastStats;
          const metrics: Record<string, number> = {};
          for (const key of ["audioPackets", "videoFrames", "videoPackets", "audioLoss", "videoLoss", "rttMs"] as const)
            if (stats[key] != null) metrics[key] = stats[key];
          for (const key of ["audioPackets", "videoFrames"] as const)
            if (stats[key] != null && previous?.[key] != null) metrics[key + "Delta"] = stats[key] - previous[key];
          this.lastStats = stats;
          this.recall?.trace("network", { diskOnly: true, metrics });
        }).catch(() => {
          if (!this.life.signal.aborted && this.lastTransport === received)
            this.reportQuality(this.quality.sample({}, received));
        });
      }
    }
    this.check();
    this.disconnected = !!disconnected;
    // A final error and dc.onclose can arrive in one poll. Honor the
    // reason first, without dispatching any work from the rejected peer.
    const packets = [];
    let rejection: ModelError | undefined;
    for (const message of messages) {
      try {
        const packet = JSON.parse(message);
        if (packet?.type === "error") {
          if (this.ready && this.recall && packet.error?.code === "limit_exceeded") {
            packets.push({ type: "receipt.limit", client_event_id: packet.client_event_id ?? packet.error.event_id ?? packet.error.client_event_id });
            continue;
          }
          rejection = nativeFailure(packet.error);
          if (this.stream && packet.error && (rejection.reason === "connection" || rejection.reason === "history"))
            rejection = this.context.rejected(this.stream, packet.error) ?? rejection;
          break;
        }
        packets.push(packet);
      } catch {
        // The prefix still contains complete state writes. No command
        // from this poll can run after a broken or rejected record.
        rejection = new ModelError("format");
        break;
      }
    }
    if (this.recall && (messages.length || this.maxPollGap >= 2000 || received - this.lastControlLog >= 2000)) {
      const counts = controlCounts(packets);
      if (messages.length && !failed && !rejection) this.observation?.received(received, messages.length, counts);
      this.recall.trace("transport", { diskOnly: true, metrics: {
        ...counts, queuedMs: queuedMs ?? 0, packets: messages.length, bufferedAmount: bufferedAmount ?? 0,
        disconnected: Number(!!disconnected), maxPollGapMs: Math.round(this.maxPollGap), maxPollMs: Math.round(this.maxPollMs),
      } });
      this.lastControlLog = received;
      this.maxPollGap = this.maxPollMs = 0;
    }
    // Keep the storage queue independent of the command decoder. A poll
    // can contain both a malformed gesture and a complete task update.
    // Install verified updates in order before an action can retire the
    // connection. Never dispatch a command from a failed transport.
    const actions = [];
    for (const packet of packets) {
      switch (packet.type) {
        case "session.created":
          if (failed || rejection) continue;
          if (this.ready || !packet.session?.id) throw new ModelError("format");
          if (this.stream) this.stream.created(packet.session, this.sessionID!);
          if (this.stream && this.voice && this.last) {
            // Authentication may take seconds. Revalidate against a new
            // observation before admitting even a first-poll tool call.
            const work = this.voice.work;
            const pending = work.pending;
            const resumed = this.stream.offer.history.resume;
            let blockedReason = "no_live_task";
            if (pending && resumed) {
              const fresh = await freshPicture(this.sample, () => !this.life.signal.aborted && this.voice!.current());
              this.check();
              if (fresh && sameVideoDesktop(this.last.layout, fresh.layout) && work.unchanged(fresh) &&
                  this.voice.canContinue(false)) {
                await this.picture(fresh, true);
                this.continuing = this.last === fresh && work.resume(this.stream.offer, fresh);
                blockedReason = "task_changed";
              } else blockedReason = "boundary_changed";
            }
            if (!this.continuing) {
              work.clear();
              if (resumed) this.recall?.trace("continuation_blocked", { diskOnly: true, reason: blockedReason });
            }
            if (this.continuing) {
              this.betweenTurns = false;
              sideDiveDiagnostic("native.task_resumed", { revision: this.stream.offer.state_snapshot.revision });
            }
          }
          if (this.stream && this.recall) {
            const { history, state_snapshot } = this.stream.offer;
            this.recall.restore(history.id, history.resume && this.continuing, state_snapshot.tasks);
          }
          this.openApp = Array.isArray(packet.session.tools) && packet.session.tools.includes("open_app");
          this.recallEnabled = !!this.recall && Array.isArray(packet.session.tools) && packet.session.tools.includes("recall_memory");
          this.combinedEnabled = this.openApp && this.recallEnabled && packet.session.tools.includes("open_app_and_recall_memory");
          this.recall?.trace(this.recallEnabled ? "registered" : "tool_unavailable",
            { metrics: { combined: Number(this.combinedEnabled), resumed: Number(!!this.stream?.offer.history.resume), continuing: Number(this.continuing) } });
          sideDiveDiagnostic("native.capabilities", { openApp: this.openApp, recall: this.recallEnabled });
          this.ready = true;
          break;
        case "memory.update":
        case "memory.update.chunk":
        case "memory.history.request":
        case "memory.attachment.request":
          if (this.ready || (!failed && !rejection)) {
            const changes = this.stream?.receive(packet);
            if (changes && this.voice) {
              const before = this.voice.work.taskKey;
              this.voice.work.update(changes, this.admitted);
              if (this.recall && before !== this.voice.work.taskKey) this.observation?.progress(this.last, "task_change");
            }
            if (changes && this.recall) {
              for (const id of changes.removed) {
                this.recall.task("task_removed", id);
                this.recall.trace("task_removed", { diskOnly: true, metrics: { taskId: id } });
              }
              for (const task of changes.tasks) {
                const stage = task.state === "done" ? "task_done" : task.hidden ? "task_hidden" :
                  task.state === "active" ? "task_active" : task.state === "queued" ? "task_queued" : "task_inactive";
                this.recall.task(stage, Number(task.id), typeof task.title === "string" ? task.title : undefined,
                  task.submission_id, task.source, task.request);
                this.recall.trace(stage, {
                  diskOnly: true, reason: task.source === "spoken_summary" ? "spoken_summary" :
                    task.source === "typed" ? "typed" : "other",
                  metrics: { taskId: Number(task.id), hasTitle: Number(!!task.title), hasRequest: Number(!!task.request) },
                });
              }
            }
          }
          break;
        case "computer.commands":
        case "tool.call":
          if (!failed && !rejection && (!this.ready || this.stream?.editing)) throw new ModelError("format");
          actions.push(packet);
          break;
        case "computer.input.nack":
        case "receipt.limit":
        case "input.accepted":
          actions.push(packet);
          break;
      }
    }
    if (rejection) throw rejection;
    if (failed) {
      if (failure && /^(?:control_(closed|error|overflow)|rtc_(closed|failed|disconnected))$/.test(failure))
        this.closeReason = failure;
      sideDiveDiagnostic("native.peer_failed", { disconnected: this.disconnected, starting: this.settingUp });
      throw new ModelError("connection");
    }
    for (const packet of actions) {
      this.check();
      switch (packet.type) {
        case "receipt.limit":
          this.recall?.limitExceeded(packet.client_event_id);
          break;
        case "computer.input.nack":
          throw new ModelError("connection");
        case "input.accepted":
          this.recall?.accepted(packet.client_event_id);
          if (this.pendingText && packet.client_event_id === this.pendingText) {
            this.recall?.trace("input_accepted");
            this.admitted = true;
            this.pendingText = undefined;
          }
          break;
        case "tool.call": {
          if (!this.ready || !this.last) throw new ModelError("format");
          const combined = packet.name === "open_app_and_recall_memory" && this.combinedEnabled;
          if ((packet.name === "recall_memory" || combined) && this.recallEnabled && this.recall) {
            const reason = this.commands!.reserveTool(packet.call_id,
              this.inputAllowed && !this.betweenTurns && !this.pendingText && !this.paused &&
              (!combined || (this.sameTask && !this.commands!.ended && this.recall.acceptsApplication)));
            if (reason === "duplicate") { this.recall.trace("duplicate", { call: packet.call_id }); break; }
            const pair = combined ? combinedRequest(packet.arguments) : undefined;
            const request = combined ? pair?.request : recallRequest(packet.arguments);
            if (reason || !request) {
              this.recall.trace("rejected", { call: packet.call_id, reason: reason ?? "invalid_arguments",
                metrics: this.recallState() });
              const gate = this.paused ? "paused" : this.pendingText ? "typing" : this.takeover ? "takeover" :
                this.betweenTurns && this.admitted ? "task_ended" : "before_input";
              const event_id = randomUUID();
              this.recall.trackResult(event_id, packet.call_id, this.recall.currentTurn);
              await this.sendResult("rejected", {
                type: "tool.result.submit", event_id, call_id: packet.call_id, status: "failed",
                output: JSON.stringify({ reason: reason ?? "invalid_arguments", retryable: false,
                  ...(reason === "before_input" && { gate }),
                  nextAction: "This call is closed. Do not retry. Wait for a new valid user request." }),
              }).catch(error => {
                this.recall?.trace("send_failed", { call: packet.call_id });
                throw error;
              });
              this.recall.trace("sent", { call: packet.call_id, metrics: { status: "unavailable" } });
              break;
            }
            // Leave the media pump free to observe corrections and disconnects.
            this.observation?.progress(this.last, "recall");
            const recall = this.recall, turn = recall.currentTurn, task = recall.currentTask;
            const application = pair ? this.startApplication(packet.call_id, pair.name, packet.input_video_capture_ntp_ms) : undefined;
            void recall.lookup(request.query, async receipt => {
              if (!this.connected || !this.connection.current() || this.voice?.current() === false ||
                  (combined && this.commands?.ended)) return false as const;
              const event_id = randomUUID();
              recall.trackResult(event_id, packet.call_id, turn, { task });
              await this.sendResult(combined ? "combined" : "recall", {
                type: "tool.result.submit", event_id, call_id: packet.call_id,
                status: receipt.status === "unavailable" && !receipt.application?.foreground ? "failed" : "succeeded",
                output: JSON.stringify(receipt),
              });
            }, packet.call_id, request, progressPosition(this.last, request.progressAnchor), application).catch(error => this.close(error));
            break;
          }
          const reason = this.commands!.acceptTool(packet, this.last, this.inputAllowed && this.sameTask, this.openApp);
          if (packet.name === "open_app") this.recall?.trace("open_app_requested", {
            diskOnly: true, call: packet.call_id, reason: reason ?? "queued",
          });
          if (reason) {
            if (reason !== "duplicate") await this.toolResult(packet.call_id, false, reason);
            sideDiveDiagnostic("native.tool_declined", { reason });
          } else this.notify();
          break;
        }
        case "computer.commands":
          if (!this.ready || !this.last) throw new ModelError("format");
          // The final task update can precede its stop in the same poll.
          const single = Array.isArray(packet.updates) && packet.updates.length === 1 && packet.updates[0]?.op === "ready"
            ? packet.updates[0]?.command?.type : undefined;
          const finishing = this.continuing && single === "computer.stop";
          const inactive = !this.sameTask && single !== "computer.stop" && single !== "computer.hangup";
          if ((!this.inputAllowed || inactive) && !finishing && !this.commands!.awaitingBoundary) {
            if (!this.inputAllowed && !this.voice && !this.stream?.offer.history.resume) throw new ModelError("format");
            const ids = this.commands!.declineBeforeInput(packet);
            this.recall?.trace("command_declined", { diskOnly: true, reason: inactive ? "task_inactive" : "before_input",
              metrics: { ...this.recallState(), batch: packet.batch_seq, rejected: ids.length } });
            if (ids.length) await this.results(ids, false);
            sideDiveDiagnostic("native.before_input", { count: ids.length, batch: packet.batch_seq });
            break;
          }
          this.recall?.trace("first_action");
          if (this.recall && Array.isArray(packet.updates)) this.recall.trace("command_received", {
            diskOnly: true, metrics: { batch: packet.batch_seq, queuedMs: queuedMs ?? 0,
              labels: packet.updates.filter((u: { command?: { type?: unknown } }) => u?.command?.type === "computer.label").length,
              entries: packet.updates.length,
              captureAgeMs: oldestCaptureAgeMs(packet.updates) ?? 0, dispatchDelayMs: Math.round(performance.now() - received) },
          });
          let declined: ReturnType<NativeCommands["accept"]>, finished: string | undefined;
          try {
            const finishTask = this.voice && !this.offered ? (id: string) => { finished = id; } : undefined;
            declined = this.commands!.accept(packet, this.last, grid, !this.offered, finishTask);
            if (this.commands!.ended || this.commands!.first?.command.op === "stop") {
              this.withdrawApplications();
              this.recall?.finish();
            }
          } catch (error) {
            // Sequence or gesture corruption cannot be skipped. Retire
            // all dependent commands and use only newly captured audio.
            this.recall?.trace("invalid_batch", { diskOnly: true, reason: batchIssue(error), metrics: this.recallState() });
            if (!this.voice || this.settingUp) throw error;
            sideDiveDiagnostic("native.invalid_batch", { ...sideDiveErrorFields(error), outstanding: !!this.offered,
              batch: Number.isSafeInteger(packet.batch_seq) ? packet.batch_seq : undefined,
              issue: batchIssue(error),
              count: Array.isArray(packet.updates) ? packet.updates.length : undefined,
              waiting: this.commands?.available, complete: this.commands?.complete });
            return this.recoverTransport();
          }
          if (finished) {
            if (!this.voice?.work.pending) this.continuing = false;
            // The service can finish one task after it already received
            // speech for the next. A task boundary is not microphone revocation.
            await this.results([finished], true);
            if (!this.onset.active && !this.onset.rising) {
              this.betweenTurns = true;
              this.recall?.finish();
            }
            this.recall?.trace("task_finished", { metrics: this.recallState() });
            // A typed submission can share the listening peer. Its only
            // response may be a stop, without a command to wake next().
            if (this.active && !this.notifying) this.received++;
            sideDiveDiagnostic("native.task_finished", { batch: packet.batch_seq });
            break;
          }
          if (declined) {
            this.recall?.trace("command_declined", { diskOnly: true, reason: "invalid_command",
              metrics: { batch: packet.batch_seq, rejected: declined.ids.length } });
            await this.results(declined.ids, false, declined.invalid);
            sideDiveDiagnostic("native.unsupported", { batch: packet.batch_seq, count: declined.ids.length });
            break;
          }
          sideDiveDiagnostic("native.commands", { batch: packet.batch_seq, count: packet.updates.length,
            queuedMs, captureAgeMs: oldestCaptureAgeMs(packet.updates) });
          this.notify();
          break;
      }
    }
  }
  private notify() {
    if (this.recall) this.commands?.bindOrigin(this.recall.currentTurn, this.recall.currentTask);
    const first = this.commands?.first;
    if (!this.voice || this.paused || this.active || this.notifying || !first || this.life.signal.aborted ||
        this.draining) return;
    this.notifying = true;
    void this.voice
      .dispatch(this.life.signal)
      .then(() => {
        this.notifying = false;
        if (this.life.signal.aborted) return;
        // A failed preflight may finish before the planner consumed even
        // one command. Never feed that first command back as new speech.
        if (this.commands?.first === first) this.retireUnfinished("preflight_failed");
        else this.notify();
      })
      .catch((e) => this.close(e));
  }
  private async refreshVideo() {
    const epoch = this.mediaEpoch;
    const view = await freshPicture(this.sample, () => !this.life.signal.aborted &&
      !this.paused && epoch === this.mediaEpoch &&
      !this.offered && !this.disconnected && this.connection.current() && this.voice?.current() !== false);
    this.check();
    if (view && !this.paused && epoch === this.mediaEpoch && !this.offered && !this.disconnected)
      await this.picture(view);
  }
  private async pump() {
    let nextFrame = 0;
    let sampling = false;
    while (!this.life.signal.aborted) {
      await this.read();
      if (this.life.signal.aborted) return;
      if (!this.offered && !this.disconnected && this.commands?.stalled) {
        sideDiveDiagnostic("native.incomplete_batch", { waiting: this.commands.available,
          awaitingBoundary: this.commands.awaitingBoundary, audio: !!this.voice });
        if (this.voice) return this.recoverTransport();
        throw new ModelError("format");
      }
      // Capture, retries and JPEG decoding must not delay the control
      // channel. Keep a single background read and the ordered publisher.
      if (!this.paused && !sampling && !this.offered && !this.disconnected && Date.now() >= nextFrame) {
        nextFrame = Date.now() + 230;
        sampling = true;
        void this.refreshVideo().catch((e) => this.close(e)).finally(() => { sampling = false; });
      }
      await delay(25);
    }
  }
  current(command: DisplayCommand) {
    return (
      !this.disconnected &&
      this.connection.current() &&
      !this.life.signal.aborted &&
      this.offered?.command === command &&
      this.commands!.current(this.offered)
    );
  }
  observeDispatch(command: DisplayCommand): DispatchObserved | undefined {
    const entry = this.offered, recall = this.recall;
    if (!recall || !entry || entry.command !== command) return;
    const origin = entry.origin ?? { turn: recall.currentTurn, task: recall.currentTask };
    return (dispatchAt, status, blockedReason) => recall.trace("dispatch_observed", {
      ...origin, call: entry.toolCallID, diskOnly: true, reason: command.op, dispatchAt,
      metrics: { status, ...(blockedReason && { blockedReason }), dispatchMs: Math.max(0, Date.now() - dispatchAt) },
    });
  }
  combinedApplication(command: DisplayCommand) {
    const entry = this.offered;
    return !!entry?.combinedScope && entry.command === command;
  }
  valid(command: DisplayCommand) {
    const entry = this.offered;
    if (!entry || !this.current(command) || this.commands!.tooOld(entry)) return false;
    if (command.op === "stop" || command.op === "hangup") return true;
    if (entry.combinedScope?.aborted) return false;
    return this.sameTask && (!!entry.independent || !entry.blocked);
  }
  private get sameTask() {
    return this.interruptedTask == null || this.interruptedTask === this.recall?.currentTask;
  }
  physicalInput(kind: InputKind, revision: number) {
    const commands = this.commands, view = this.last;
    if (!this.recall || !commands || !view || this.life.signal.aborted || !this.inputAllowed ||
        revision <= (view.boundary?.inputRevision ?? -1)) return;
    this.lastInput = kind;
    if (this.offered && !this.offered.independent && inputConflicts(inputScope(this.offered.command), kind)) {
      this.offered.blocked = true;
      this.interruptedTask ??= this.recall.currentTask;
    }
    if (commands.available || !commands.complete || commands.needsPicture || this.offered?.blocked)
      commands.requirePicture(view, revision);
  }
  private preserveTask() {
    this.recall!.inputConflict();
    this.interruptedTask ??= this.recall!.currentTask;
  }
  private async decline(expired: { reason: string; entries: Entry[] }) {
    if (this.recall && expired.reason === "user_input_changed") this.preserveTask();
    this.recall?.trace("command_declined", { diskOnly: true, reason: expired.reason,
      metrics: { rejected: expired.entries.length, inputKind: this.lastInput ?? "unknown" } });
    return this.respond(expired.entries, false, expired.reason);
  }
  private async results(ids: string[], sent: boolean, invalid?: string, canvas?: CanvasResult) {
    await this.sendResult("command", {
      type: "computer.command.results",
      event_id: randomUUID(),
      held_modifiers: [],
      results: ids.map((command_id) => ({
        command_id,
        ...(sent ? { status: "succeeded", ...(canvas?.canvases && { output: { canvases: canvas.canvases } }) }
          : { status: "failed", code: this.stream && invalid === command_id ? "invalid_command" :
            (command_id === ids[0] && canvas?.code) || "execution_failed" }),
        timestamp: performance.now() / 1000,
      })),
    });
  }
  private withdrawApplications() {
    for (const pending of this.applications.values()) pending.resolve();
    this.applications.clear();
  }

  // A combined call owns exactly one queue entry and one outgoing result.
  // Settle the application side even on preflight rejection or withdrawal.
  private startApplication(id: string, name: string, capture: unknown) {
    const recall = this.recall!, scope = recall.requestScope, turn = recall.currentTurn, task = recall.currentTask;
    const started = performance.now();
    const reason = this.commands!.enqueueApplication(id, { name }, capture, this.last!, scope);
    recall.trace("open_app_requested", { diskOnly: true, call: id, reason: reason ?? "queued", metrics: { combined: 1 } });
    const promise = new Promise<ApplicationResult | undefined>(resolve => {
      if (reason) resolve({ reason });
      else {
        this.applications.set(id, { resolve });
        this.notify();
      }
    });
    return promise.then(result => {
      recall.trace("application_ready", { diskOnly: true, turn, task, call: id,
        reason: result?.foreground ? "foreground" : result?.reason ?? "withdrawn",
        metrics: { applicationMs: Math.round(performance.now() - started) } });
      return result;
    });
  }

  private async toolResult(call_id: string, sent: boolean, reason = "execution_failed", foregroundDisplayID?: number) {
    const layout = this.last?.layout;
    const tile = sent && foregroundDisplayID != null && layout?.topology != null
      ? layout.displays.find(d => d.displayID === foregroundDisplayID && d.available) : undefined;
    // Give the operator the observed location in its own video pixels.
    // Window titles, app identity and user content stay out of this receipt.
    const output: ApplicationResult = sent ? { foreground: true, ...(tile && { foregroundDisplay: {
      imageRect: tile.imageRect, primary: tile.bounds[0] === 0 && tile.bounds[1] === 0,
    } }) } : { reason, ...(reason === "application_not_frontmost" &&
      { foreground: false, launchMayHaveOccurred: true }) };
    const combined = this.applications.get(call_id);
    if (combined) {
      this.applications.delete(call_id);
      combined.resolve(output);
      return;
    }
    await this.sendResult("application", {
      type: "tool.result.submit", event_id: randomUUID(), call_id,
      status: sent ? "succeeded" : "failed",
      output: JSON.stringify(output),
    });
  }
  private async refreshAfterMiss(entry: Entry, releasedAt?: number) {
    const before = this.last;
    if (!before || !this.current(entry.command)) return;
    // Keep polling withdrawals during capture. Publish a new observation
    // even if the screen is visually unchanged. Never resend the gesture.
    const after = Math.max(before.layout.captureTime, releasedAt ?? 0);
    const fresh = await freshPicture(
      () => this.sample(undefined, false, undefined, after),
      () => this.current(entry.command),
    ).catch(() => undefined);
    if (!fresh || !this.current(entry.command) || !sameVideoDesktop(before.layout, fresh.layout) ||
        fresh.layout.captureTime <= after ||
        fresh.boundary?.inputRevision !== entry.inputRevision) return;
    if (releasedAt != null && ((fresh.layout.displays.find(d => d.role === "main")?.captureTime ?? 0) <= releasedAt ||
        fresh.boundary?.buttonsDown !== false || fresh.boundary.keysDown !== false || !this.valid(entry.command))) return;
    const publishedAt = Date.now();
    await this.picture(fresh, true);
    if (!this.current(entry.command) || this.last !== fresh) return;
    if (releasedAt != null && !this.valid(entry.command)) return;
    return this.commands!.discardFollowing(entry, fresh, releasedAt != null ? publishedAt : undefined);
  }
  private revokeInput() {
    this.recall?.reset();
    this.recall?.feedback("takeover");
    this.continuing = false;
    this.voice?.work.clear();
    this.admitted = false;
    this.takeover = this.onset.active || this.onset.rising ? "speaking" : "quiet";
  }
  interruptBeforeInput() {
    const entry = this.offered;
    if (!this.voice || !entry || !this.commands || this.commands.ended || this.life.signal.aborted) return false;
    this.offered = undefined;
    this.active = false;
    this.received = 0;
    this.idle = false;
    let tail: Entry[] = [];
    if (this.recall) {
      this.preserveTask();
      tail = this.commands.conflict(this.last!);
    } else {
      this.revokeInput();
      this.commands.invalidate("user_input_changed", this.last?.layout.captureTime);
    }
    this.draining = this.commands.awaitingBoundary;
    const withdrawn = !this.commands.current(entry);
    const rejected = withdrawn ? tail : [entry, ...tail];
    this.recall?.trace("preflight_cancelled", { diskOnly: true, reason: entry.command.op, call: entry.toolCallID,
      metrics: { rejected: rejected.length, inputKind: this.lastInput ?? "unknown" } });
    if (rejected.length) void this.respond(rejected, false, "user_input_changed").catch(e => this.close(e));
    sideDiveDiagnostic("native.preflight_cancelled", { command: entry.command.op, withdrawn });
    return true;
  }
  async receipt(command: DisplayCommand, result: NativeReceipt, reason?: string, foregroundDisplayID?: number) {
    const releasedAt = typeof result === "object" && "dragReleasedAt" in result ? result.dragReleasedAt : undefined;
    const canvas = typeof result === "object" && !("dragReleasedAt" in result) ? result : undefined;
    const sent = typeof result === "boolean" ? result : !!canvas && !canvas.code;
    const entry = this.offered;
    if (!entry || entry.command !== command) throw new ModelError("format");
    this.check();
    if (releasedAt != null && (!this.recall || command.op !== "drag" || reason !== "drag_destination_changed" ||
        !Number.isSafeInteger(releasedAt) || releasedAt <= 0 || !this.valid(command))) return false;
    if (!sent && !entry.independent && entry.blocked && this.current(command) && reason !== "application_not_frontmost")
      reason = "user_input_changed";
    if (command.op !== "move" && command.op !== "wait" || !sent) {
      this.recall?.trace(sent ? "action_dispatched" : "action_declined", {
        ...entry.origin, diskOnly: true, reason: command.op, call: entry.toolCallID,
        metrics: { ...this.recallState(), status: sent ? "sent" : reason ?? "not_sent",
          labels: Number(command.op === "mark" && command.shape.type === "computer.label") },
      });
    }
    // A provider withdrawal between planning and dispatch is terminal.
    // The provider already cancelled the IDs, so do not invent a result.
    const stale = !sent && (reason === "stale_observation" ||
      (reason === "input_cancelled" && this.commands!.tooOld(entry)));
    // Input can interrupt the helper after admission but before the first
    // event. Only an explicit not-sent receipt reaches this cancellation path.
    const cancelled = !sent && !stale && reason === "input_cancelled";
    if ((stale || cancelled) && !this.commands!.current(entry)) {
      sideDiveDiagnostic("native.withdrawn", { command: command.op, count: entry.ids.length });
      this.offered = undefined;
      this.idle = false;
      return true;
    }
    if ((stale || cancelled) && !this.current(command)) return false;
    // Only a known miss can fail this offer and discard speculative
    // actions. Never turn an unknown delivery into a retry.
    const takeover = cancelled || (!sent && reason === "user_input_changed" && this.current(command));
    let tail: Entry[] = [];
    if (takeover && this.recall) {
      this.preserveTask();
      tail = this.commands!.conflict(this.last!);
    } else if (takeover || stale) {
      if (stale) this.confirmedUnsent = entry;
      this.commands!.invalidate(takeover ? "user_input_changed" : "stale_observation", this.last?.layout.captureTime);
      if (takeover) this.revokeInput();
    }
    const discarded = sent || takeover || stale ? tail : await this.refreshAfterMiss(entry, releasedAt);
    if (releasedAt != null) {
      this.recall?.trace("drag_released", { diskOnly: true, reason: discarded ? "fresh_picture" : "unsafe_boundary",
        metrics: { rejected: discarded?.length ?? 0 } });
      if (!discarded) return false;
    }
    const recoverable = discarded !== undefined;
    this.check();
    const count = await this.respond([entry, ...(discarded ?? [])], sent, reason, foregroundDisplayID, canvas);
    if (sent && command.op !== "wait" && command.op !== "move")
      this.observation?.progress(this.last, command.op === "mark" && command.shape.type === "computer.label" ? "label" : command.op);
    sideDiveDiagnostic("native.receipt", { count, command: command.op, sent, recoverable, takeover,
      ...(!sent && { discarded: discarded?.length, revision: this.last?.layout.revision }) });
    if (!recoverable) return false;
    this.offered = undefined;
    this.confirmedUnsent = undefined;
    this.idle = false;
    this.received++;
    return true;
  }
  private async respond(entries: Entry[], sent: boolean, reason?: string, foregroundDisplayID?: number, canvas?: CanvasResult) {
    let ids: string[] = [];
    let count = 0;
    for (const item of entries) {
      if (item.toolCallID) {
        if (ids.length) await this.results(ids, sent, undefined, canvas);
        canvas = undefined;
        ids = [];
        if (item.combinedScope && !this.applications.has(item.toolCallID)) continue;
        await this.toolResult(item.toolCallID, sent, item === entries[0] ? reason : "prior_action_failed", foregroundDisplayID);
        count++;
      } else {
        ids.push(...item.ids);
        count += item.ids.length;
      }
    }
    if (ids.length) await this.results(ids, sent, undefined, canvas);
    return count;
  }
  async *next(request: Request, signal: AbortSignal): AsyncGenerator<StreamItem> {
    const view = request.desktop!;
    const started = Date.now();
    let waiting = false;
    this.active = true;
    // Never issue a dependent step without a receipt. A missing local
    // outcome is not evidence of a broken signaling socket.
    if (this.offered) {
      sideDiveDiagnostic("native.missing_receipt", { command: this.offered.command.op });
      if (this.voice) return this.retireUnfinished("missing_receipt");
      throw new ModelError("format");
    }
    await this.picture(view);
    while (true) {
      signal.throwIfAborted();
      this.check();
      if (this.disconnected) {
        await delay(40, undefined, { signal });
        continue;
      }
      if (this.commands!.available || this.commands!.awaitingBoundary) {
        const current = this.last!;
        if (!current.current()) {
          await delay(25, undefined, { signal });
          continue;
        }
        const now = Date.now();
        const expired = this.commands!.expired(current, now);
        if (expired) {
          const count = await this.decline(expired);
          sideDiveDiagnostic("native.expired", { count, reason: expired.reason });
          waiting = false;
          this.received++;
          this.idle = false;
          continue;
        }
        if (this.commands!.awaitingBoundary) {
          // The pump still reads cancellation / release packets and
          // samples the desktop. Never offer a partial or stale group.
          if (!waiting) sideDiveDiagnostic("native.awaiting_boundary", {
            complete: this.commands!.complete, buttonsDown: current.boundary?.buttonsDown,
            keysDown: current.boundary?.keysDown, pending: this.commands!.available,
          });
          waiting = true;
          await delay(30, undefined, { signal });
          continue;
        }
        const entry = this.commands!.take(current, now)!;
        this.offered = entry;
        this.recall?.trace("command_offered", { ...entry.origin, diskOnly: true, reason: entry.command.op,
          call: entry.toolCallID, metrics: { ...this.recallState(), queuedMs: Math.max(0, now - entry.created),
            labels: Number(entry.command.op === "mark" && entry.command.shape.type === "computer.label") } });
        this.recall?.feedback("command_offered", { reason: entry.command.op });
        yield { displayCommand: entry.command, nativeView: current };
        return;
      }
      // A drained batch is not an ask, a completion or a hangup. No
      // amount of silence advances or closes the operator's session.
      // A withdrawal can drain the batch while the host is sampling its
      // first picture. The voice channel still owns the next instruction.
      if ((this.received || (this.voice && this.notifying)) && !this.idle && this.commands!.complete) {
        this.idle = true;
        sideDiveDiagnostic("native.idle", { audio: !!this.voice, receipts: this.received });
        yield { nativeIdle: { listening: !!this.voice } };
        if (this.voice) return;
      }
      if (!this.received && Date.now() - started > 45000) throw new ModelError("timeout");
      await delay(30, undefined, { signal });
    }
  }
  private observeWait() {
    const { voice, last } = this;
    if (!voice || !last || !this.connected || !voice.current() || !this.connection.current()) return;
    this.observation?.sample({ view: last, active: voice.work.pending, single: voice.work.single,
      takeover: !!this.takeover, speaking: this.speechActive, offered: !!this.offered,
      authorized: !!this.stream && !!this.commands?.complete && !this.commands.available && !this.commands.awaitingBoundary &&
        !this.paused && !this.pendingText && !this.draining &&
        this.inputAllowed && this.sameTask && !this.commands.needsPicture && !this.betweenTurns && voice.canContinue(false),
      disconnected: this.disconnected, lastPoll: this.lastPoll, pendingWrites: this.pendingWrites,
      pendingAudioBytes: this.pendingAudioBytes });
  }

  private async sendResult(kind: string, packet: object) {
    if (!this.recall) return this.peer.send(packet);
    const started = performance.now();
    const key = Symbol();
    this.pendingWrites.set(key, started);
    const call = "call_id" in packet && typeof packet.call_id === "string" ? packet.call_id : undefined;
    this.recall.trace("receipt_started", { diskOnly: true, reason: kind, call });
    const signal = this.voice ? this.life.signal : AbortSignal.any([this.life.signal, AbortSignal.timeout(15_000)]);
    let cancel!: () => void;
    const closed = new Promise<never>((_, reject) => {
      cancel = () => reject(new ModelError("connection"));
      signal.addEventListener("abort", cancel, { once: true });
    });
    try {
      this.check();
      await Promise.race([this.peer.send(packet), closed]);
      this.recall.trace("receipt_sent", { diskOnly: true, call, reason: kind, elapsedMs: Math.round(performance.now() - started) });
    } catch (error) {
      this.recall.trace("receipt_failed", { diskOnly: true, call, reason: kind, elapsedMs: Math.round(performance.now() - started) });
      throw error;
    } finally {
      this.pendingWrites.delete(key);
      signal.removeEventListener("abort", cancel);
    }
  }

  private get inputAllowed() {
    return this.admitted || (this.continuing && !!this.voice?.work.pending);
  }
  private recallState() {
    return {
      inputKind: this.lastInput ?? "unknown", activeTasks: this.voice?.work.count ?? 0,
      pendingCommands: this.commands?.pendingCount ?? 0, pendingLookups: this.recall?.pendingCount ?? 0,
      awaitingFrame: Number(!!this.commands?.needsPicture), offered: Number(!!this.offered),
      incompleteGroup: Number(this.commands?.complete === false), draining: Number(this.draining),
      admitted: Number(this.admitted), betweenTurns: Number(this.betweenTurns), pendingText: Number(!!this.pendingText),
      paused: Number(this.paused), continuing: Number(this.continuing), pendingTask: Number(!!this.voice?.work.pending),
      speaking: Number(this.speechActive),
    };
  }
  private recoverTransport() {
    if (this.stream && this.voice?.work.pending && !this.speechActive)
      return this.close(new ModelError("connection"));
    return this.retireUnfinished("invalid_stream");
  }
  private retireUnfinished(reason: string) {
    this.closeReason = reason;
    this.close();
    this.voice?.renew();
  }
  retire() {
    if (!this.active) return;
    this.active = false;
    if (this.life.signal.aborted) return;
    if (!this.voice) return this.close();
    // After an idle notification the next batch may already be arriving.
    // notify() will dispatch it once this local run has retired.
    if (this.offered || (!this.idle && (!this.commands?.complete || this.commands.available || this.commands.ended))) {
      // Never transfer gesture state, old microphone samples or input grants.
      return this.retireUnfinished("unfinished_turn");
    }
    this.received = 0;
    this.idle = false;
    this.notify();
  }
}

export class NativeSession {
  get separateInput() { return !!this.realtimeMemory && !!this.connection.negotiate; }
  physicalInput(kind: InputKind, revision: number) {
    (this.active ?? this.microphone)?.physicalInput(kind, revision);
  }
  private readonly context: NativeContext;
  private active?: NativeChannel;
  private microphone?: NativeChannel;
  private stopListening?: () => void;
  private owner?: string;
  constructor(
    private connection: RealtimeConnection,
    private sample: Sample,
    private make: () => Peer = () => new NativePeer(),
    private realtimeMemory?: RealtimeMemoryPort,
    writeback?: MemoryWriter,
  ) {
    this.context = new NativeContext(writeback);
  }
  ownsVoice(signal: AbortSignal) {
    return !signal.aborted && this.microphone?.life.signal === signal && this.connection.current();
  }
  async openVoice(
    runner: SideDiveSession,
    signal: AbortSignal,
    failed: (reason?: DuplexFailure) => void,
    current: (pausedForDraft?: boolean) => boolean,
    renew: () => void,
  ) {
    this.stopListening?.();
    if (signal.aborted || !current() || !this.connection.current()) return;
    if (this.connection.negotiate) this.retire();
    const listening = (): boolean => this.stopListening === discard && !signal.aborted &&
      current(this.microphone?.pausedForDraft) && this.connection.current();
    const history = new RecallHistory();
    const work = new NativeVoiceWork(title => runner.setNativeWork?.(title));
    const discard = () => {
      if (this.stopListening !== discard) return;
      this.stopListening = undefined;
      signal.removeEventListener("abort", discard);
      link.close();
      this.microphone = undefined;
      work.clear();
      history.clear();
    };
    const fail = (reason?: DuplexFailure) => {
      if (!listening()) return;
      discard();
      failed(reason);
    };
    // The microphone owns the reconnect loop. A new peer negotiates a
    // fresh grant and desktop, never inherits command IDs or replays PCM.
    const link = new VoiceLink({
      trace: randomUUID(), protocol: NATIVE_REALTIME_PROTOCOL, signal, current: listening, failed: fail,
      state: (reconnecting, repeat) => runner.voiceTransport?.(reconnecting, repeat),
      create: (lost, writable) => {
        let channel: NativeChannel | undefined;
        return {
          diagnosticTrace: randomUUID(),
          get speechActive() { return channel?.speechActive; },
          get speechQuietMs() { return channel?.speechQuietMs; },
          open: async () => {
            const view = await freshPicture(this.sample, listening).catch(error => {
              if (!(error instanceof CaptureUnavailable)) throw error;
              fail("desktopUnavailable");
              return undefined;
            });
            if (!view || !listening()) return;
            channel = this.microphone = new NativeChannel(this.connection, this.sample, this.make, this.context, {
              work, history, canContinue: offered => runner.canContinueNativeWork?.(offered) === true,
              current: listening, writable,
              failed: (error, interrupted) => {
                if (!listening() || this.microphone !== channel) return;
                if (error instanceof CaptureUnavailable) return fail("desktopUnavailable");
                lost(error instanceof ModelError ? error : new ModelError("connection"), interrupted);
              },
              renew: () => queueMicrotask(() => {
                if (!listening() || this.microphone !== channel) return;
                sideDiveDiagnostic("native.voice_renew", { reason: "unfinished_turn" });
                renew();
              }),
              dispatch: life => runner.acceptNativeCommands(this, life),
            }, this.realtimeMemory);
            await channel.start(view);
          },
          push: chunk => channel?.audio(chunk),
          close: () => channel?.close(),
        };
      },
    });
    this.stopListening = discard;
    signal.addEventListener("abort", discard, { once: true });
    await link.open();
    if (!listening()) { discard(); return; }
    // open() can also return after handing off to a retry. Only the
    // first successful session.created ends the initial connection state.
    if (link.drained && runner.state?.connecting) runner.voiceTransport(false, false);
    return {
      pauseForDraft: () => {
        if (!this.connection.negotiate || !link.drained) return;
        const channel = this.microphone, resume = channel?.pauseForDraft();
        if (resume) return () => this.microphone === channel && listening() && resume();
      },
      push(chunk: Buffer) {
        if (chunk.length % 2) return;
        for (let at = 0; at < chunk.length; at += audioBudgetBytes)
          link.push(chunk.subarray(at, at + audioBudgetBytes));
      },
      discard,
    };
  }
  async *plan(request: Request, signal: AbortSignal): AsyncGenerator<StreamItem> {
    if (!request.desktop || !request.submissionID || signal.aborted) throw new ModelError("format");
    if (this.owner !== request.submissionID) {
      this.retire();
      this.owner = request.submissionID;
      if (request.fromVoice && this.microphone) this.active = this.microphone;
      else if (this.stopListening && this.connection.negotiate) {
        // The composer reopens the microphone on submit. Join that peer
        // rather than negotiating a competing snapshot of the same call.
        if (!request.instruction.trim()) throw new ModelError("format");
        const listening = this.stopListening;
        // VoiceLink may have started a replacement while the first open()
        // was completing. Wait for this lease, never a retired peer.
        const until = performance.now() + 25000;
        while (this.stopListening === listening && this.owner === request.submissionID &&
               !this.microphone?.connected && this.connection.current() && performance.now() < until) {
          await delay(25, undefined, { signal });
        }
        signal.throwIfAborted();
        if (this.stopListening !== listening || !this.microphone?.connected || this.owner !== request.submissionID)
          throw new ModelError("connection");
        this.active = this.microphone;
        await this.active.append(request, signal);
      } else {
        // A drained or retired microphone never becomes a typed request.
        if (!request.instruction.trim()) throw new ModelError("format");
        const channel = (this.active = new NativeChannel(this.connection, this.sample, this.make, this.context, undefined, this.realtimeMemory));
        const abort = () => channel.close();
        signal.addEventListener("abort", abort, { once: true });
        try {
          await channel.start(request.desktop, request);
        } catch (error) {
          // A rejected grant has no usable peer. The planner may retry
          // the same submission after a throttle, before sending any text.
          if (this.active === channel) this.retire();
          throw error;
        } finally {
          signal.removeEventListener("abort", abort);
        }
      }
    }
    if (!this.active) throw new ModelError("connection");
    yield* this.active.next(request, signal);
  }
  observeDispatch(command: DisplayCommand) {
    return this.active?.observeDispatch(command);
  }
  combinedApplication(command: DisplayCommand) {
    return this.active?.combinedApplication(command) === true;
  }
  valid(command: DisplayCommand) {
    return this.active?.valid(command) === true;
  }
  interruptBeforeInput(submissionID: string) {
    return this.owner === submissionID && this.active === this.microphone &&
      this.active?.interruptBeforeInput() === true;
  }
  async receipt(command: DisplayCommand, result: NativeReceipt, reason?: string, foregroundDisplayID?: number) {
    if (!this.active) throw new ModelError("connection");
    return this.active.receipt(command, result, reason, foregroundDisplayID);
  }
  retire() {
    if (this.active === this.microphone) this.active?.retire();
    else this.active?.close();
    this.active = undefined;
    this.owner = undefined;
  }
  close() {
    this.stopListening?.();
    this.retire();
    this.microphone?.close();
    this.microphone = undefined;
    this.context.close();
  }
}
