import { NATIVE_REALTIME_PROTOCOL } from "../model-platform/profile.js";
import { ModelError } from "../model-platform/error.js";
import { speechEnergy } from "../model-platform/voice-energy.js";
import { sideDiveDiagnostic, sideDiveErrorFields } from "./diagnostics.js";
import { bytesPerMs, pendingVoiceExpired, shortEndpointMs } from "./voice-buffer.js";

export type SpeechBreak = "speaking" | "pending";
type Socket = {
  readonly diagnosticTrace: string;
  readonly speechActive?: boolean;
  readonly speechQuietMs?: number;
  open(signal: AbortSignal): Promise<void>;
  push(pcm: Buffer): boolean | void;
  close(): void;
};
type Settings = {
  trace: string;
  protocol: string;
  signal: AbortSignal;
  current(): boolean;
  create(closed: (error?: ModelError, interrupted?: SpeechBreak) => boolean, writable: () => void): Socket;
  state(reconnecting: boolean, repeat: boolean): void;
  failed(reason?: "limit" | "authorization" | "history"): void;
};

export class VoiceLink {
  private socket?: Socket;
  private readonly started = performance.now();
  private stopped = false;
  private ready = false;
  private retry?: NodeJS.Timeout;
  private streak = 0;
  private onlineAt?: number;
  private interruptedAt?: number;
  private queued: Buffer[] = [];
  private bytes = 0;
  private peakBytes = 0;
  private oldest?: number;
  private latest?: number;
  private dropped = 0;
  private repeat = false;
  private cut = false;
  private quiet = 0;
  private noise = 96;
  private ambientMs = 0;
  private ambientMin = Infinity;

  constructor(private readonly o: Settings) {}

  private active() { return !this.stopped && !this.o.signal.aborted && this.o.current(); }

  get drained() {
    return this.ready && this.active() && !this.cut && !this.queued.length;
  }

  async open() {
    if (!this.active()) return;
    const socket = this.o.create(
      (error, interrupted) => this.lost(socket, error, interrupted),
      () => {
        // An old device may complete a write after the lease or peer changed.
        if (this.socket !== socket || !this.ready || !this.queued.length || !this.active()) return;
        this.expire();
        this.drain(socket);
      },
    );
    this.socket = socket;
    try { await socket.open(this.o.signal); }
    catch (error) {
      if (this.socket !== socket || !this.active()) return;
      if (this.o.protocol !== "qwen-omni-realtime" && this.o.protocol !== NATIVE_REALTIME_PROTOCOL) throw error;
      sideDiveDiagnostic("voice.session.reconnect_failure", {
        protocol: this.o.protocol, attempt: this.streak, ...sideDiveErrorFields(error),
      }, this.o.trace);
      this.lost(socket, error);
      return;
    }
    if (this.socket !== socket || !this.active()) return;
    // Check the queue in the phase that produced it, before a reconnect
    // or first grant turns into an ordinary writable connection.
    this.expire();
    this.ready = true;
    this.onlineAt = performance.now();
    const started = this.interruptedAt;
    this.interruptedAt = undefined;
    const buffered = this.queued.length;
    const dropped = this.dropped;
    this.dropped = 0;
    this.drain(socket);
    if (this.socket !== socket || !this.active()) return;
    // Do not invite a repeat while the recognizer still cannot take it.
    if (this.cut) this.o.state(true, true);
    else if (started != null || this.repeat) this.restored();
    sideDiveDiagnostic(started != null ? "voice.session.reconnected" : "voice.session.ready", {
      protocol: this.o.protocol, socketTrace: socket.diagnosticTrace, attempt: this.streak,
      bufferedPackets: buffered, forwardedPackets: buffered - this.queued.length, droppedDuringReconnect: dropped,
      elapsedMs: Math.round(performance.now() - (started ?? this.started)),
    }, this.o.trace);
  }

  // Once the device has accepted its budget, keep the rest in the same
  // ordered, expiring handoff used for connection setup. A completion can
  // wake the tail even when there is no more microphone input.
  private drain(socket: Socket) {
    while (this.queued.length && this.active() && this.socket === socket) {
      const next = this.queued[0];
      if (socket.push(next) === false) break;
      // A synchronous send error can itself retire this socket.
      if (this.queued[0] !== next) return;
      this.queued.shift();
      this.bytes -= next.length;
    }
    if (this.queued.length || this.oldest == null) return;
    sideDiveDiagnostic("voice.session.audio_drained", { protocol: this.o.protocol,
      peakMs: Math.round(this.peakBytes / bytesPerMs), elapsedMs: Math.round(performance.now() - this.oldest),
    }, this.o.trace);
    this.oldest = this.latest = undefined;
    this.peakBytes = 0;
  }

  private restored() {
    const repeat = this.repeat;
    this.repeat = false;
    if (repeat) sideDiveDiagnostic("voice.session.repeat_requested", { protocol: this.o.protocol }, this.o.trace);
    this.o.state(false, repeat);
  }

  private lost(socket: Socket, error?: unknown, interrupted?: SpeechBreak) {
    if (socket !== this.socket || !this.active()) return false;
    this.socket = undefined;
    this.ready = false;
    this.ambientMs = 0;
    this.ambientMin = Infinity;
    const { protocol, trace } = this.o;
    const reason = error instanceof ModelError ? error.reason : "connection";
    const retryable = protocol === "qwen-omni-realtime"
      ? ["invalid_request", "throttled", "connection", "timeout"].includes(reason)
      : protocol === NATIVE_REALTIME_PROTOCOL && ["throttled", "connection", "timeout"].includes(reason);
    if (!retryable) {
      sideDiveDiagnostic("voice.session.lost", { protocol, reason }, trace);
      if (reason === "limit" || reason === "authorization" || reason === "history") this.o.failed(reason);
      else this.o.failed();
      return false;
    }
    const now = performance.now();
    if (this.onlineAt != null && now - this.onlineAt >= 10_000) this.streak = 0;
    this.onlineAt = undefined;
    this.interruptedAt ??= now;
    if (interrupted) this.repeat = true;
    if (interrupted === "speaking") this.discardQueue(socket.speechQuietMs ?? 0);
    this.o.state(true, this.repeat);
    // Never give up the user's microphone lease because the relay ended a
    // connection. Back off repeated short-lived handshakes, not normal use.
    const delayMs = reason === "throttled" ? Math.min(8000, 1000 * 2 ** Math.min(3, this.streak))
      : !this.streak ? 0 : Math.min(8000, 250 * 2 ** Math.min(5, this.streak - 1));
    sideDiveDiagnostic("voice.session.reconnecting", {
      protocol, reason, attempt: ++this.streak, delayMs, interrupted,
    }, trace);
    const connect = () => {
      this.retry = undefined;
      if (this.active()) void this.open();
    };
    if (delayMs) {
      this.retry = setTimeout(connect, delayMs);
      this.retry.unref?.();
    } else connect();
    return true;
  }

  // An office fan can be louder than the default quiet threshold. Learn
  // a floor from complete idle windows only, before an outage. The minimum
  // rejects short peaks and the ceiling keeps loud speech out of the floor.
  // Never learn from a cut-off utterance or suppress normal live audio.
  private sampleAmbient(pcm: Buffer) {
    if (this.socket?.speechActive !== false) {
      this.ambientMs = 0;
      this.ambientMin = Infinity;
      return;
    }
    if (!pcm.length || pcm.length % 2) return;
    const { rms } = speechEnergy(pcm);
    this.ambientMin = Math.min(this.ambientMin, rms);
    this.ambientMs += pcm.length / bytesPerMs;
    if (this.ambientMs < 1000) return;
    this.noise = Math.min(280, this.ambientMin / 2);
    this.ambientMs = 0;
    this.ambientMin = Infinity;
  }

  private discardQueue(quietAfterSpeech?: number) {
    // The end of this queue may already contain part or all of the
    // quiet interval after a lost utterance. Count it before erasing PCM.
    let quiet = 0;
    for (let i = this.queued.length - 1; i >= 0; i--) {
      const packet = this.queued[i];
      if (speechEnergy(packet, this.noise).voiced) {
        quietAfterSpeech = 0;
        break;
      }
      quiet += packet.length / bytesPerMs;
    }
    if (this.queued.length) sideDiveDiagnostic("voice.session.buffer_discarded", {
      protocol: this.o.protocol, packets: this.queued.length, durationMs: Math.round(this.bytes / bytesPerMs),
      interrupted: quietAfterSpeech != null, quietMs: Math.round(quiet + (quietAfterSpeech ?? 0)),
    }, this.o.trace);
    this.dropped += this.queued.length;
    for (const packet of this.queued) packet.fill(0);
    this.queued = [];
    this.oldest = this.latest = undefined;
    this.bytes = this.peakBytes = this.quiet = 0;
    if (quietAfterSpeech != null) {
      quiet += quietAfterSpeech;
      this.repeat = true;
      this.cut = quiet < shortEndpointMs;
      if (this.cut) this.quiet = quiet;
      else if (this.ready) this.restored();
    }
  }

  private expire(incoming = 0) {
    const phase = this.ready ? "writing" : this.interruptedAt == null ? "startup" : "reconnect";
    if (!pendingVoiceExpired(phase, this.bytes + incoming, this.oldest, this.latest, performance.now())) return;
    // Only the old queue is about to be discarded. The packet that
    // crosses the limit may be the very first word of a new request.
    // A quiet rotation must neither create nor clear a speech break.
    this.discardQueue(this.ready && this.socket?.speechActive ? this.socket.speechQuietMs ?? 0 : undefined);
  }

  push(pcm: Buffer) {
    if (!this.active()) return;
    if (this.ready && !this.cut && !this.queued.length) {
      this.sampleAmbient(pcm);
      if (this.socket?.push(pcm) !== false) return;
    }
    this.expire(pcm.length);
    if (this.cut) {
      // The old recognizer heard a prefix. Discard its unfinished suffix
      // through a quiet boundary. Never turn it into a fresh instruction.
      const { voiced } = speechEnergy(pcm, this.noise);
      this.quiet = voiced ? 0 : this.quiet + pcm.length / bytesPerMs;
      if (this.quiet >= shortEndpointMs) {
        this.cut = false;
        if (this.ready) this.restored();
      }
      this.dropped++;
      return;
    }
    this.latest = performance.now();
    this.oldest ??= this.latest;
    this.queued.push(Buffer.from(pcm));
    this.bytes += pcm.length;
    this.peakBytes = Math.max(this.peakBytes, this.bytes);
  }

  close() {
    this.stopped = true;
    clearTimeout(this.retry);
    for (const packet of this.queued) packet.fill(0);
    this.queued = [];
    this.oldest = this.latest = undefined;
    this.bytes = 0;
    this.socket?.close();
    this.socket = undefined;
  }
}
