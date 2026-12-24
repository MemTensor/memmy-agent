import type { DesktopSpeechService, SpeechClientEvent } from "../speech-session.js";
import type { DuplexAudioInput, DuplexFailure, ListeningFailure, SpeechInput } from "./live-input.js";
import type { SideDiveSession } from "./session.js";
import type { CloudMicrophone } from "./cloud-microphone.js";
import { VoiceActivity } from "../model-platform/voice-energy.js";
import { sideDiveDiagnostic } from "./diagnostics.js";
import { bytesPerMs, pendingVoiceExpired, shortEndpointMs } from "./voice-buffer.js";

type VoiceStream = Pick<
  DesktopSpeechService,
  "onEvent" | "start" | "pushAudio" | "cancel" | "stop" | "onSessionInvalidated"
>;
type VoiceSession = Pick<
  SideDiveSession,
  "prime" | "listening" | "voiceBegan" | "partial" | "stop" | "submit"
> & Partial<Pick<SideDiveSession, "holdVoiceInput" | "canDeferVoiceInterruption" | "hasChatVoiceTask" | "timing" | "voiceTransport">>;
type OpenDuplexAudio = (signal: AbortSignal, failed: (reason?: DuplexFailure) => void) => Promise<DuplexAudioInput | undefined>;

const prolongedQuiet = 1100;
// A fresh ASR packet during measured silence is a better endpoint candidate
// than a prefix from the middle of the utterance. Allow a lagging recognizer
// to publish that packet before considering its last unchanged hypothesis.
const quietReadMs = 320;

// Per recognizer, independent of the microphone session. Keep a confirmed
// phrase distinct from an explicitly empty final and from a socket close.
function recognitionState() {
  return { hasFinal: false, emptyFinal: false, revised: false, finished: false };
}

// The employee ASR has no phrase ID. Compare words for ownership only.
// The submitted text always comes verbatim from the provider's final.
const speechWords = new Intl.Segmenter(undefined, { granularity: "word" });
function words(text: string) {
  const parts: string[] = [];
  for (const part of speechWords.segment(text)) if (part.isWordLike) parts.push(part.segment);
  return parts;
}

// For deciding which uncertain endpoints to hold, never for submitted text.
function lexicalKey(text: string) {
  return words(text).join("").toLowerCase();
}

function updatedPhrase(previous: string, partial: string, final: string) {
  // ASR may capitalize a sentence only at the endpoint. Compare all
  // three readings consistently: a case change alone is never new speech.
  // Submission and reuse still require the recognizer's exact final.
  previous = previous.toLowerCase();
  partial = partial.toLowerCase();
  final = final.toLowerCase();
  const spoken = (s: string) => s.trim().replace(/[\p{P}\s]+$/u, "");
  const draft = words(partial), confirmed = words(final);
  const old = words(previous).join(""), current = draft.join(""), result = confirmed.join("");
  if (!current || !result || current === old || result === old) return false;
  if (spoken(final).startsWith(spoken(partial))) return true;

  // A late endpoint can omit a pending correction. Never accept an older
  // prefix or a shorter phrase that dropped words from the new hypothesis.
  if (!old || !current.startsWith(old) || !result.startsWith(old)) return false;
  if (result.length < current.length && (current.startsWith(result) || confirmed.length < draft.length)) return false;

  // The prior partial can end mid-word. Require a shared complete word
  // beyond that boundary before allowing the provider to revise the tail.
  let shared = 0;
  for (const [i, word] of draft.entries()) {
    if (confirmed[i] !== word) return false;
    shared += word.length;
    if (shared > old.length) return true;
  }
  return false;
}

/** One microphone session can span several recognition requests. While a
 * sentence is being finalized retain a bounded PCM tail in memory and deliver
 * it to the next request. No old request can reply after mute or account loss. */
export class LiveVoice {
  private epoch = 0;
  private on = false;
  private committed = "";
  private partial = "";
  private quietAfterPartialMs = 0;
  private trailingVoiceMs = 0;
  private stalePrefix?: string;
  private setHypothesis(next: string, boundary = false) {
    if (!next || next !== this.partial) this.quietAfterPartialMs = 0;
    // A repeated partial or punctuation alone cannot account for extra
    // speech. This comparison may only withhold, never approve, an input.
    if (!next || !this.partial || (next !== this.partial &&
        lexicalKey(next) !== lexicalKey(this.partial))) this.trailingVoiceMs = 0;
    if (boundary) this.stalePrefix = undefined;
    this.partial = next;
  }
  private flush?: NodeJS.Timeout;
  private overdue?: () => void;
  // A second confirmed onset before the first endpoint. Once its old
  // final is retained, a blank withdrawal cannot release that prefix.
  private resumed?: { previous?: string; quiet?: boolean; extendedInQuiet?: boolean };
  private rise?: {
    first: boolean;
    previous?: string;
    release?: (retire: boolean) => void;
    timeout: NodeJS.Timeout;
  };
  private buffered?: { release(retire: boolean): void; timeout?: NodeJS.Timeout; awaitingOnset?: boolean };
  private unconfirmed?: { release(retire: boolean): void; quietDraft?: string };
  private detach?: () => void;
  private releaseInvalidation: () => void;
  private starting = false;
  private disposed = false;
  private editing = false;
  private resumeDraft?: () => boolean;
  private replacing = false;
  private recognition = recognitionState();
  // The energy detector can disarm before the first words arrive. Keep
  // that onset until its phrase ends, not just while the level is high.
  private phraseVoiced = false;
  private withdrawn = false;
  private agentId = "";
  private reconnectTimer?: NodeJS.Timeout;
  private reconnecting = false;
  private retryCount = 0;
  private connectedAt?: number;
  private repeatAfterGap = false;
  private activity = new VoiceActivity();
  private discardingTail = false;
  private rotating = false;
  private nextRecognizerStarted = false;
  private queued: Buffer[] = [];
  private queuedBytes = 0;
  private queuedAt?: number;
  private lastQueuedAt?: number;
  private input?: SpeechInput;
  private submitted?: SpeechInput;
  private duplex?: { controller: AbortController; input?: DuplexAudioInput; lastBuffered?: true };
  private onset: Buffer[] = [];
  private clearOnset() {
    for (const b of this.onset) b.fill(0);
    this.onset = [];
  }
  private abandonInput() {
    this.input?.discard();
    this.input = undefined;
    this.clearOnset();
  }
  private retireSubmitted() {
    this.submitted?.discard();
    this.submitted = undefined;
  }
  private retractInput() {
    // During stop(), all incoming PCM already belongs to the next ASR.
    // A blank final from the draining socket can only withdraw its own
    // segment. Preserve even a single unconfirmed onset packet.
    if (this.rotating && this.nextRecognizerStarted) return;
    if (!this.input?.ownsDelivery) {
      this.input?.discard();
      this.input = undefined;
    }
    if (!this.rotating || !this.rise) this.clearOnset();
  }

  constructor(
    private speech: VoiceStream,
    private session: VoiceSession,
    private silence: () => void,
    private readonly openInput?: () => SpeechInput | undefined,
    private readonly openTranscript?: () => SpeechInput | undefined,
    private readonly openDuplex?: OpenDuplexAudio,
    private readonly capture?: (pcm: Buffer, at: number) => void,
    private readonly cloudMic?: CloudMicrophone,
  ) {
    if (!openDuplex) this.attach();
    this.releaseInvalidation = speech.onSessionInvalidated(() => {
      if (!this.replacing && (this.on || this.starting)) this.end("speech", false);
    });
  }
  private attach() {
    if (this.detach) return;
    // A callback already queued by the previous stream must also retire.
    let current = true;
    const remove = this.speech.onEvent((event) => {
      if (current) this.receive(event);
    });
    this.detach = () => {
      current = false;
      remove();
      this.detach = undefined;
    };
  }
  private retire(cancel: boolean) {
    this.detach?.();
    if (!cancel || this.openDuplex) return;
    // DesktopSpeechService.cancel also notifies its owner synchronously.
    this.replacing = true;
    try {
      this.speech.cancel();
    } finally {
      this.replacing = false;
    }
  }
  async start(agentId: string) {
    if (this.disposed || this.on || this.starting) return;
    this.starting = true;
    if (this.buffered) {
      clearTimeout(this.buffered.timeout);
      this.buffered.timeout = undefined;
    }
    this.agentId = agentId;
    this.session.prime();
    await this.open();
  }
  // Continuous ASR belongs to the same authorized microphone. Discard
  // everything the previous recognizer might already have heard. Only
  // previously unsent packets from a fresh utterance can cross the gap.
  private reconnectSpeech(reason: string) {
    if (!this.on || this.editing || this.disposed || this.openDuplex) return;
    const retrying = this.reconnecting;
    const repeat = retrying ? this.repeatAfterGap :
      !!(this.committed || this.partial || this.rise || this.unconfirmed || this.activity.active || this.activity.rising);
    const now = performance.now();
    const streak = this.connectedAt != null && now - this.connectedAt >= 10_000 ? 0 : this.retryCount;
    if (retrying) {
      // An unsuccessful handshake heard no PCM. Keep the same bounded
      // gap and the same status until a recognizer actually accepts it.
      this.epoch++;
    } else {
      this.discardingTail ||= this.activity.rising;
      this.reset(true);
    }
    this.retire(true);
    this.rotating = this.reconnecting = true;
    this.repeatAfterGap = repeat;
    this.retryCount = streak + 1;
    const generation = this.epoch;
    if (repeat && !retrying) this.session.partial("", "unclear");
    this.session.voiceTransport?.(true, repeat);
    const delayMs = reason === "session_limit" ? Math.min(8000, 1000 * 2 ** Math.min(3, streak)) :
      streak ? Math.min(8000, 250 * 2 ** Math.min(5, streak - 1)) : 0;
    sideDiveDiagnostic("voice.asr.reconnecting", { reason, attempt: this.retryCount, delayMs, repeat });
    const connect = () => {
      if (this.epoch !== generation || !this.on || this.disposed || this.editing) return;
      this.reconnectTimer = undefined;
      void this.open();
    };
    if (!delayMs) connect();
    else {
      this.reconnectTimer = setTimeout(connect, delayMs);
      this.reconnectTimer.unref?.();
    }
  }
  private pendingExpired(now: number, incoming = 0) {
    return pendingVoiceExpired(this.openDuplex ? "startup" : "reconnect",
      this.queuedBytes + incoming, this.queuedAt, this.lastQueuedAt, now);
  }
  private bufferPending(chunk: Buffer, now: number) {
    this.queuedAt ??= now;
    this.lastQueuedAt = now;
    this.queuedBytes += chunk.length;
    this.queued.push(chunk);
  }
  private dropBufferedAudio() {
    this.cloudMic?.reset();
    const interrupted = this.activity.active || this.activity.rising || !!this.partial;
    const durationMs = this.queuedBytes / bytesPerMs;
    for (const packet of this.queued) packet.fill(0);
    this.queuedAt = this.lastQueuedAt = undefined;
    this.queued.length = this.queuedBytes = 0;
    this.discardingTail = interrupted && this.activity.quiet < shortEndpointMs;
    this.repeatAfterGap ||= interrupted;
    this.phraseVoiced = false;
    if (!this.discardingTail) this.activity.reset();
    if (this.reconnecting) {
      this.abandonInput();
      this.nextRecognizerStarted = false;
      this.settleRise(true);
      if (interrupted) this.session.partial("", "unclear");
    }
    this.finishBuffered(true);
    sideDiveDiagnostic("voice.gap_expired", { duplex: !!this.openDuplex, durationMs, interrupted });
  }
  private async open() {
    if (this.openDuplex) {
      const duplex: NonNullable<LiveVoice["duplex"]> = { controller: new AbortController() };
      this.duplex = duplex;
      this.on = this.starting = true;
      // The listener state authorizes opening the provider's microphone
      // stream. Keep any PCM already in flight in arrival order.
      this.session.listening(true);
      if (this.duplex !== duplex) return;
      const failed = (reason?: DuplexFailure) => { if (this.duplex === duplex) this.end(reason ?? "speech"); };
      try {
        const input = await this.openDuplex(duplex.controller.signal, failed);
        if (this.duplex !== duplex) {
          input?.discard();
          return;
        }
        if (!input) return failed();
        duplex.input = input;
        this.starting = this.rotating = false;
        if (this.pendingExpired(performance.now())) this.dropBufferedAudio();
        if (this.queuedBytes) sideDiveDiagnostic("voice.startup_buffered", { durationMs: this.queuedBytes / bytesPerMs });
        this.queuedAt = this.lastQueuedAt = undefined;
        if (this.repeatAfterGap) {
          this.repeatAfterGap = false;
          this.session.voiceTransport?.(false, true);
        }
        this.awaitBufferedAudio();
        this.queuedBytes = 0;
        for (const packet of this.queued.splice(0)) {
          if (this.duplex !== duplex) break;
          input.push(packet);
        }
        if (this.duplex === duplex && duplex.lastBuffered) this.finishBuffered(false);
      } catch { failed(); }
      return;
    }
    const generation = this.epoch;
    const result = await this.speech
      .start({ agentId: this.agentId }, () => {
        if (generation !== this.epoch || this.disposed) return;
        if (this.on) this.reconnectSpeech("closed");
        else this.end("speech");
      })
      .catch(() => ({ ok: false as const, code: "upstream_error" }));
    if (generation !== this.epoch || this.disposed) return;
    if (!result.ok) {
      if (this.on && (result.code === "upstream_error" || result.code === "session_timeout" ||
        result.code === "session_limit"))
        return this.reconnectSpeech(result.code);
      this.end("speech");
      return;
    }
    this.attach();
    this.connectedAt = performance.now();
    if (this.pendingExpired(this.connectedAt)) this.dropBufferedAudio();
    this.queuedAt = this.lastQueuedAt = undefined;
    if (this.reconnecting) {
      sideDiveDiagnostic("voice.asr.reconnected", { attempt: this.retryCount, bufferedPackets: this.queued.length });
      this.reconnecting = false;
      this.session.voiceTransport?.(false, this.repeatAfterGap);
      this.repeatAfterGap = false;
    }
    const first = this.starting;
    this.recognition = recognitionState();
    this.starting = this.rotating = this.nextRecognizerStarted = false;
    this.on = true;
    if (first) {
      this.awaitBufferedAudio();
      this.session.listening(true);
    }
    this.queuedBytes = 0;
    for (const packet of this.queued.splice(0)) {
      if (!this.on || generation !== this.epoch || this.rotating) break;
      this.speech.pushAudio(packet);
    }
  }
  private cancelFlush() {
    clearTimeout(this.flush);
    this.overdue = undefined;
  }
  private settleRise(retire = false) {
    const rise = this.rise;
    this.rise = undefined;
    if (!rise) return;
    clearTimeout(rise.timeout);
    rise.release?.(retire);
  }
  private holdUntilTranscript(quietDraft?: string) {
    if (this.unconfirmed) {
      if (this.rotating) this.nextRecognizerStarted = true;
      else if (this.unconfirmed.quietDraft) {
        // A real onset now backs the draft. Losing its final must pause
        // the run, even if the recognizer never revises the words.
        this.setHypothesis(this.unconfirmed.quietDraft);
        delete this.unconfirmed.quietDraft;
      }
      return true;
    }
    if (this.rotating || this.buffered || this.input || this.committed || this.partial || this.resumed ||
        !this.session.canDeferVoiceInterruption) return false;
    const release = this.rise?.release ?? this.session.holdVoiceInput?.();
    if (!release) return false;
    if (this.rise) this.rise.release = undefined;
    this.unconfirmed = { release, quietDraft };
    if (quietDraft) this.quietAfterPartialMs = 0;
    sideDiveDiagnostic("voice.asr.hold", { source: quietDraft ? "quiet_partial" : "onset" });
    return true;
  }
  private settleTranscript(result: "words" | "empty" | "interrupted") {
    const hold = this.unconfirmed;
    if (!hold) return;
    this.unconfirmed = undefined;
    sideDiveDiagnostic("voice.asr.release", { result });
    // Audio queued during stop() belongs to the next recognizer. Even
    // its first packet must keep the original action behind the barrier.
    if (result === "empty" && this.rise && !this.rise.release) this.rise.release = hold.release;
    else hold.release(result === "interrupted");
  }
  // A renderer can flag queued speech while the recognizer is starting.
  // The hint can only block input. Await the actual audio in its original order.
  bufferedSpeech() {
    if (this.buffered || this.disposed || this.editing) return;
    const release = this.session.holdVoiceInput?.(true);
    if (!release) return;
    this.buffered = { release };
    this.awaitBufferedAudio();
  }
  private awaitBufferedAudio() {
    const hold = this.buffered;
    // Audio can precede AudioContext.resume(). The service has its own
    // startup timeout. Bound missing IPC on either side of that startup.
    if (!this.starting && hold && !hold.timeout)
      hold.timeout = setTimeout(() => this.end("microphone"), 1100);
  }
  private finishBuffered(retire: boolean) {
    const hold = this.buffered;
    if (!hold) return;
    this.buffered = undefined;
    clearTimeout(hold.timeout);
    // The last queued packet can still be waiting for corroboration.
    if (!retire && this.rise && !this.rise.release) this.rise.release = hold.release;
    else hold.release(retire);
  }
  private retainQuietBoundary() {
    // A delayed final can arrive after all the quiet PCM but immediately
    // before the next onset. Silence only arms the existing onset check.
    if (this.resumed && this.committed && !this.partial && this.activity.quiet > prolongedQuiet) {
      this.resumed.quiet = true;
      this.activity.reset();
    }
  }
  // A hesitation can leave a pending prefix even after the recognizer
  // has reported the continuation. A newer hypothesis may start a read,
  // but cannot clear that prefix or change the endpoint veto.
  private prepareRead(text: string, quiet: boolean) {
    if (!this.input?.prepareTranscript || this.nextRecognizerStarted || this.rise || this.buffered) return;
    const extended = (!this.resumed || (this.resumed.previous && this.resumed.previous !== this.partial)) &&
      (!this.stalePrefix || !this.stalePrefix.startsWith(lexicalKey(this.partial)));
    this.input.prepareTranscript(text, quiet && extended ? "quiet" : "update");
  }
  push(data: unknown, lastBuffered = false, capturedAt?: number) {
    if (
      !this.on ||
      this.editing ||
      !(data instanceof Uint8Array) ||
      !data.byteLength ||
      data.byteLength > 8192 ||
      data.byteLength % 2
    )
      return;
    const chunk = Buffer.from(data);
    this.capture?.(chunk, capturedAt ?? Date.now());
    // Expire only what was already buffered. Sampling the next packet
    // first could classify its onset as part of an old, silent gap.
    const now = performance.now();
    if ((this.reconnecting || (this.duplex && !this.duplex.input)) &&
        this.pendingExpired(now, chunk.length)) this.dropBufferedAudio();
    // A fresh recognizer has no knowledge of speech that began on the old
    // connection. Never put the rest of a cancelled utterance in its queue.
    // Only actual PCM can establish the gap, including during reconnection.
    if (this.openDuplex || this.discardingTail) {
      const discard = this.discardingTail;
      this.activity.sample(chunk, false);
      if (this.activity.quiet >= shortEndpointMs) {
        this.activity.reset();
        this.discardingTail = false;
      }
      if (discard) {
        if (lastBuffered) this.finishBuffered(true);
        return;
      }
    }
    if (this.openDuplex) {
      const duplex = this.duplex;
      if (!duplex) return;
      try {
        if (duplex.input) {
          duplex.input.push(chunk);
          if (lastBuffered && this.duplex === duplex) this.finishBuffered(false);
        } else {
          this.bufferPending(chunk, now);
          if (lastBuffered) duplex.lastBuffered = true;
        }
      } catch { this.end("speech"); }
      return;
    }
    if (!this.cloudMic) return this.pushSpeech(chunk, lastBuffered, now);
    const frames = this.cloudMic.process(chunk);
    // Reuse the startup hold for the first possible onset. Never let a
    // pending correction race a write while awaiting its second packet.
    if (this.cloudMic.pending && (!this.buffered || lastBuffered)) {
      this.bufferedSpeech();
      if (this.buffered) this.buffered.awaitingOnset = true;
    }
    const finish = !this.cloudMic.pending && (lastBuffered || !!this.buffered?.awaitingOnset);
    if (finish && !frames.length) this.finishBuffered(false);
    const generation = this.epoch;
    for (const [index, frame] of frames.entries()) {
      if (generation !== this.epoch) break;
      this.pushSpeech(frame, finish && index === frames.length - 1, now);
    }
  }
  private pushSpeech(chunk: Buffer, lastBuffered: boolean, now: number) {
    const speaking = this.activity.active;
    const restart = this.activity.sample(chunk, (!this.rotating && !!this.partial) || !!this.input?.ended?.());
    if (this.resumed && this.activity.voicedPacket) this.resumed.extendedInQuiet = false;
    // A partial can stay unchanged while the speaker continues without
    // any pause. Require a whole endpoint interval of contiguous voiced
    // PCM on this same recognizer. Silence and elapsed time do not count.
    if (this.partial && this.trailingVoiceMs < shortEndpointMs) {
      this.trailingVoiceMs = !this.rotating && !this.buffered && !lastBuffered && this.activity.voicedPacket
        ? this.trailingVoiceMs + chunk.length / 32 : 0;
      // Retain this veto across revisions of the same phrase. An older
      // endpoint may arrive after a preview already added a restriction.
      if (this.trailingVoiceMs >= shortEndpointMs) this.stalePrefix = lexicalKey(this.partial);
    }
    // Time of arrival at the main process, not microphone capture time.
    if (this.session.timing && this.activity.voicedPacket)
      this.session.timing({ kind: "voiced_packet", buffered: !!this.buffered || lastBuffered, durationMs: chunk.length / 32 });
    // After a second full quiet interval the recognizer still hasn't
    // identified the continuation. Invalidate it before inviting a new
    // instruction. Neither a clock timeout nor a buffered pause suffices.
    if (this.resumed?.quiet && this.committed && !this.partial && !this.rotating &&
        !this.rise && !this.buffered && !lastBuffered && this.activity.quiet > prolongedQuiet) {
      this.discardUnfinishedSpeech();
      this.session.timing?.({ kind: "repeat_requested" });
      this.session.partial("", "unclear");
      return;
    }
    this.retainQuietBoundary();
    if (!this.rise && this.activity.rising) {
      this.rise = {
        first: !this.rotating && !this.committed && !this.partial,
        previous: restart ? this.partial : undefined,
        release: this.session.holdVoiceInput?.(),
        // Missing PCM is not silence. Retire rather than send on timeout.
        timeout: setTimeout(() => this.end("microphone"), 1100),
      };
    }
    if ((!speaking || restart) && this.activity.active) {
      this.phraseVoiced = true;
      this.session.timing?.({ kind: "speech_rise" });
      const previous = restart ? this.partial : this.rise?.previous;
      const continuing = !this.resumed?.quiet && !!this.input &&
        !!(previous || this.partial || this.committed || this.resumed || this.rotating ||
          this.input.ownsDelivery || this.input.ended?.());
      if (this.resumed?.quiet) {
        // Fresh, corroborated speech after a held endpoint is a new request.
        this.resumed = undefined;
        this.committed = "";
        this.setHypothesis("", true);
        this.session.partial("", true);
      } else if (previous) this.resumed = { previous: this.partial ? previous : undefined };
      this.withdrawn = false;
      this.cancelFlush();
      // Hand the temporary hold to the confirmed rise. Only a transcript
      // may turn a possible interruption into a change of task.
      if (this.cloudMic && this.buffered) this.finishBuffered(false);
      const deferred = this.holdUntilTranscript();
      if (!deferred) this.session.voiceBegan();
      if (!deferred && this.openInput) {
        this.retireSubmitted();
        const newRecognizer = this.rotating && !this.nextRecognizerStarted;
        if (newRecognizer) this.nextRecognizerStarted = true;
        // A short pause in the same ASR hypothesis is not a new user
        // instruction. Keep streaming on its wire until the server ends it.
        if (continuing) this.input?.resume?.(newRecognizer);
        else {
          this.input?.discard();
          this.input = undefined;
          try { this.input = this.openInput(); } catch { /* ASR still owns transcript submission. */ }
        }
        for (const b of this.onset) this.input?.push(b);
        this.clearOnset();
      }
    }
    // The normal microphone gate, mute and editing checks run above.
    // Never forward a noise-only onset or keep PCM across instructions.
    if (this.openInput) {
      if (this.activity.rising && !this.activity.active) {
        if (this.onset.length >= 12) this.onset.shift()?.fill(0);
        this.onset.push(Buffer.from(chunk));
      } else {
        this.clearOnset();
        if (this.activity.active) this.input?.push(chunk);
      }
    }
    if (this.rise && !this.activity.rising) {
      // A single noise packet must not turn off the original endpoint.
      if (this.rise.previous && this.partial && this.activity.quiet) this.activity.active = true;
      this.settleRise();
      const due = this.overdue;
      this.overdue = undefined;
      due?.();
    }
    if (lastBuffered) this.finishBuffered(false);
    if (this.rotating) {
      if (this.reconnecting) return this.bufferPending(chunk, now);
      if ((this.queuedBytes += chunk.length) > 160_000) {
        this.reconnectSpeech("rotation_overflow");
        return;
      }
      this.queued.push(chunk);
      return;
    }
    this.speech.pushAudio(chunk);
    // Wait for actual quiet PCM, not a gap in ASR events. The provider
    // can still rewrite or retract this text and owns the endpoint.
    if (this.partial && this.activity.active && !lastBuffered && this.input?.prepareTranscript) {
      const threshold = this.resumed && !(this.input.preparingSequence && this.resumed.extendedInQuiet)
        ? shortEndpointMs + quietReadMs : shortEndpointMs;
      if (this.activity.quiet >= threshold && this.activity.quiet - chunk.length / bytesPerMs < threshold)
        this.prepareRead((this.committed + this.partial).trim(), true);
    }
    // A quiet interval can request a final transcript. The ASR service
    // owns the words and the model decides what the utterance means.
    // A pause followed by speech normally leaves the endpoint in the
    // recognizer's hands. A fresh extension *after* the last burst
    // lets us request a final after the longer quiet interval. The
    // partial still cannot seal, and a late prefix still cannot submit.
    // An in-task correction can arrive below the local energy threshold,
    // or span several bursts on one ASR stream. Don't borrow quiet from
    // before the latest hypothesis. Ask for the provider's final even
    // when the usual single-burst endpoint never armed.
    const chat = this.session.hasChatVoiceTask ?? this.session.canDeferVoiceInterruption;
    const quietDraft = this.unconfirmed?.quietDraft;
    this.quietAfterPartialMs = (quietDraft || (this.partial && chat)) &&
      !this.rise && !this.buffered && !lastBuffered && !this.activity.voicedPacket
      ? this.quietAfterPartialMs + chunk.length / bytesPerMs : 0;
    if (this.quietAfterPartialMs >= prolongedQuiet ||
        (this.unconfirmed && !quietDraft && !this.buffered && !lastBuffered && this.activity.quiet >= shortEndpointMs))
      void this.finalize();
    else if (this.activity.active && this.partial && this.activity.quiet >= shortEndpointMs &&
        (!this.resumed || (this.resumed.extendedInQuiet && this.input?.preparingSequence &&
          this.activity.quiet >= shortEndpointMs + quietReadMs && !this.buffered && !lastBuffered &&
          !this.stalePrefix?.startsWith(lexicalKey(this.partial)))))
      void this.finalize();
    else if (this.activity.active && this.activity.quiet > prolongedQuiet && !this.partial) {
      this.activity.reset(!this.withdrawn && !this.resumed);
      // Quiet PCM alone cannot prove that a pending correction was empty.
      // Wait for a transcript, a withdrawal, or explicit user intervention.
      if (this.withdrawn && !this.resumed) {
        this.stalePrefix = undefined;
        this.withdrawn = false;
        if (this.committed) this.schedule();
        else this.session.partial("");
      }
    }
  }
  private async finalize() {
    const generation = this.epoch;
    const pending = this.unconfirmed;
    // Audio arriving during stop() belongs to the next recognizer. A
    // draining final cannot clear that next phrase's onset evidence.
    const voiced = this.phraseVoiced;
    this.phraseVoiced = false;
    const started = performance.now();
    this.rotating = true;
    this.activity.reset();
    const done = await this.speech.stop().catch(() => ({ ok: false }));
    if (this.epoch !== generation || !this.on) return;
    sideDiveDiagnostic("voice.asr.endpoint", { elapsedMs: Math.round(performance.now() - started),
      bufferedMs: this.queuedBytes / bytesPerMs, hasPartial: !!this.partial, ok: done.ok,
      voiced, quietDraft: !!this.unconfirmed?.quietDraft, ...this.recognition });
    // Do not promote a partial transcript, even if the transport also
    // returned it in a best-effort aggregate after disconnecting.
    if (done.ok && this.partial) {
      this.reconnectSpeech("incomplete_final");
      return;
    }
    if (!done.ok) {
      this.end("speech");
      return;
    }
    if (pending && this.unconfirmed === pending) {
      // stop() may also resolve after a socket close or a timeout. Only
      // the provider's terminal frame confirms a genuinely empty turn.
      if (!this.recognition.finished) return this.reconnectSpeech("incomplete_endpoint");
      if (this.nextRecognizerStarted) this.unconfirmed = { release: pending.release };
      else this.settleTranscript("empty");
    }
    this.retire(false);
    await this.open();
  }
  private receive(event: SpeechClientEvent) {
    if (!this.on || this.editing || this.disposed) return;
    if (event.type === "finished" && this.rotating) {
      // Several WebSocket frames may arrive before stop() resumes.
      // Only hypotheses received before the terminal frame belong here.
      this.recognition.finished = true;
      this.retire(false);
      return;
    }
    if (event.type === "finished" && this.recognition.hasFinal && !this.partial && !this.unconfirmed) {
      // Keep the sentence timer across a clean socket change. A previous
      // final cannot account for the start of a subsequent utterance.
      this.rotating = true;
      this.retire(true);
      void this.open();
      return;
    }
    if ((event.type === "error" && (event.code === "session_timeout" || event.code === "upstream_error")) ||
        event.type === "finished") {
      this.reconnectSpeech(event.code ?? "finished");
      return;
    }
    if (event.type === "error") {
      this.end("speech");
      return;
    }
    // A missing field is not a withdrawal of the current phrase.
    if (typeof event.text !== "string") return;
    // A standalone punctuation packet is not the missing continuation.
    const text = this.resumed && event.type === "final" && !words(event.text).length ? "" : event.text;
    this.session.timing?.({ kind: event.type });
    // Only the provider's settled phrase can submit a task. A live
    // reading can authorize one navigation on its own revision.
    if (this.resumed?.quiet && this.rise) return;
    // An isolated draft without a matching onset is provisional even
    // just after a final or a rotation. Measure quiet AFTER this draft
    // before requesting a clean endpoint, never before reserving input.
    // Block input now, but do not interrupt the plan or expose this as a
    // new utterance. A revision or a final takes the regular speech path.
    // A timeout or disconnect can never count as a clean empty endpoint.
    if (event.type === "partial" && text.trim()) {
      const draft = text.trim();
      const previous = this.unconfirmed?.quietDraft ?? this.partial;
      if (previous && previous !== draft) this.recognition.revised = true;
      if (this.unconfirmed?.quietDraft === draft) return;
      if (!this.unconfirmed && !this.rise && !this.activity.active && !this.phraseVoiced &&
          !this.withdrawn && this.holdUntilTranscript(draft)) return;
    }
    const confirmed = !!this.unconfirmed && !!text.trim();
    if (confirmed) {
      this.session.voiceBegan();
      this.retireSubmitted();
      this.settleTranscript("words");
    }
    if (event.type === "partial") {
      const next = text.trim();
      if (!next && !this.partial) return;
      if (!next) this.retractInput();
      const pending = this.activity.active || !!this.rise?.previous || !!this.resumed;
      this.withdrawn = !next && pending;
      if (this.input?.liveTranscript && this.resumed?.previous && next !== this.partial) {
        const before = lexicalKey(this.resumed.previous), heard = lexicalKey(next);
        this.resumed.extendedInQuiet = !this.rotating && !this.rise && !this.buffered && this.activity.quiet > 0 &&
          !!before && heard.length > before.length && heard.startsWith(before) && heard !== lexicalKey(this.partial);
      }
      this.setHypothesis(next);
      if (this.partial) this.cancelFlush();
      else if (!pending) {
        if (!this.rise) this.activity.reset();
        if (this.committed) this.schedule();
      }
      const hypothesis = (this.committed + text).trim();
      // The recognizer may hear a quiet speaker before the local onset
      // gate, or replace a withdrawn hypothesis without a second onset.
      // Only bind the transcript. Never reopen or replay partial PCM.
      if (!this.input && this.openTranscript && next && !this.rotating && !this.resumed &&
          !this.rise) {
        if (!confirmed) {
          this.retireSubmitted();
          this.session.voiceBegan();
        }
        try {
          const source = this.openTranscript();
          if (source?.transcriptOnly) this.input = source;
          else source?.discard();
        } catch { /* The final transcript can still drive the normal request. */ }
      }
      // A draining recognizer may still update the displayed prefix. It
      // cannot supply the new segment's planning intent.
      this.input?.awaitingTranscript?.((this.rotating && this.nextRecognizerStarted) ||
        (!!this.resumed?.previous && next === this.resumed.previous));
      if (next && this.input?.liveTranscript) {
        const source = this.input, revision = this.activity.revision;
        source.liveTranscript?.(hypothesis, () => this.input === source && this.on && !this.disposed &&
          !this.editing && !this.rotating && !this.buffered && !this.rise && !this.discardingTail &&
          this.activity.active && this.activity.quiet < quietReadMs && this.activity.revision === revision &&
          this.partial === next && !this.withdrawn && !this.stalePrefix?.startsWith(lexicalKey(next)));
      }
      if (next) this.prepareRead(hypothesis, this.rotating || this.activity.active && this.activity.quiet >= quietReadMs);
      // A recognizer can retract a prefix while the speaker continues.
      if (!hypothesis && pending) this.session.partial("", true);
      else this.session.partial(hypothesis);
      return;
    }
    if (!text.trim()) this.recognition.emptyFinal = true;
    if (!text.trim() && !this.partial && !this.withdrawn) return;
    if (!text.trim()) this.retractInput();
    this.withdrawn = false;
    this.cancelFlush();
    // A final matching the earlier partial is evidence for that phrase
    // only. Keep the prefix for a continuation. A changed hypothesis
    // followed by its final can also complete a single, continuous phrase.
    const previous = this.resumed?.previous;
    const uncovered = this.stalePrefix?.startsWith(lexicalKey(text));
    const unresolved = !text.trim()
      ? !!this.resumed || !!this.rise?.previous
      : uncovered || (!!previous && !updatedPhrase(previous, this.partial, text));
    this.resumed = unresolved ? {} : undefined;
    this.setHypothesis("", true);
    // A segment boundary must not truncate or finalize a partial instruction.
    if (text.trim()) this.recognition.hasFinal = true;
    if (!this.rotating && !unresolved) this.phraseVoiced = false;
    this.committed += text;
    this.retainQuietBoundary();
    const nextSpeech = unresolved || (this.rotating && this.activity.active);
    this.input?.awaitingTranscript?.(nextSpeech);
    if (this.committed.trim()) this.session.partial(this.committed);
    else if (nextSpeech) this.session.partial("", true);
    else this.session.partial("");
    if (nextSpeech) {
      this.session.timing?.({ kind: "endpoint_held" });
      return;
    }
    // A first phrase can be final after just one packet. A previous
    // partial, sentence or rotating stream could instead own this final.
    if (this.rise?.first && !this.rotating && text.trim()) this.settleRise();
    if (!this.rise) this.activity.reset();
    this.schedule();
  }
  private schedule() {
    const generation = this.epoch;
    this.cancelFlush();
    if (!this.rise && !this.buffered && !this.activity.active && this.committed.trim())
      this.input?.prepareTranscript?.(this.committed.trim(), "final");
    const send = () => {
      if (generation !== this.epoch || !this.on || this.editing || this.partial || this.activity.active) return;
      // Keep the original deadline. A single noise packet must not restart
      // the timer, and a confirmed rise cancels even a past-due submission.
      if (this.rise) {
        this.overdue = send;
        return;
      }
      const request = this.committed.trim();
      this.committed = "";
      const origin = request ? this.input?.windowAtOnset?.() : undefined;
      const id = request ? this.input?.seal(request) : undefined;
      const orphan = !id && this.input?.ownsDelivery;
      if (!id) this.abandonInput();
      const input = this.input;
      this.input = undefined;
      this.clearOnset();
      if (orphan) {
        this.session.partial("", "replaced");
        return;
      }
      if (!request) return;
      if (id) this.submitted = input;
      // A failed seal retires the media, not the foreground constraint.
      this.session.timing?.({ kind: "voice_submit" });
      const result = origin ? this.session.submit(request, true, id, origin)
        : id ? this.session.submit(request, true, id) : this.session.submit(request, true);
      if (id) void result.finally(() => {
        if (this.submitted === input) this.retireSubmitted();
      });
    };
    this.flush = setTimeout(send, 160);
  }
  private reset(discardTail = false) {
    this.cloudMic?.reset();
    this.resumeDraft = undefined;
    clearTimeout(this.reconnectTimer);
    if (this.reconnecting) this.session.voiceTransport?.(false, false);
    this.queuedAt = this.lastQueuedAt = undefined;
    this.reconnectTimer = this.connectedAt = undefined;
    this.reconnecting = this.repeatAfterGap = false;
    this.retryCount = 0;
    const duplex = this.duplex;
    this.duplex = undefined;
    duplex?.controller.abort();
    duplex?.input?.discard();
    this.abandonInput();
    this.retireSubmitted();
    this.nextRecognizerStarted = false;
    this.phraseVoiced = false;
    this.epoch++;
    this.cancelFlush();
    this.settleRise(true);
    this.settleTranscript("interrupted");
    this.finishBuffered(true);
    this.resumed = undefined;
    this.committed = "";
    this.setHypothesis("", true);
    this.withdrawn = false;
    for (const packet of this.queued) packet.fill(0);
    this.queued.length = this.queuedBytes = 0;
    this.discardingTail = discardTail && (this.discardingTail || this.activity.active) &&
      this.activity.quiet < shortEndpointMs;
    if (!this.discardingTail) this.activity.reset();
  }
  // IME composition can start before the first provisional text reaches
  // the composer. Leave recognition and unfinished speech on their usual
  // cancellation path. Never convert provisional text into a submission.
  compositionStarted() {
    if (this.disposed || !this.on || this.editing || this.starting || this.discardingTail ||
        this.activity.active || this.activity.rising || this.buffered) return;
    this.resumeDraft = this.duplex?.input?.pauseForDraft?.();
    if (!this.resumeDraft) return;
    this.editing = true;
    this.epoch++;
  }
  draft(text: string) {
    const editing = !!text.trim();
    if (editing) {
      this.finishBuffered(true);
      this.compositionStarted();
    }
    if (this.disposed || (!this.on && !this.starting) || this.editing === editing) return;
    this.editing = editing;
    if (editing) {
      // The composer takes over immediately, even before the recognizer
      // returns a partial. No audio from this interval may reach a later turn.
      this.reset();
      this.retire(true);
      this.session.partial("", "replaced");
    } else {
      const resume = this.resumeDraft;
      this.resumeDraft = undefined;
      if (resume?.()) return;
      if (resume) this.reset();
      this.rotating = true;
      void this.open();
    }
  }
  captureInterrupted() {
    if (this.disposed || !this.on || this.editing) return;
    this.cloudMic?.reset(true);
    // Missing audio cannot serve as a sentence boundary. Only retire a
    // recognizer that could join two fragments into one instruction.
    if (this.buffered || this.rise || this.unconfirmed || this.partial || this.committed || this.activity.active || this.activity.rising) {
      // A device gap can split the very first 40 ms from the rest of
      // speech. A deliberate Stop still permits immediate new speech.
      this.discardingTail ||= this.activity.rising;
      this.discardUnfinishedSpeech(true);
    }
  }
  discardUnfinishedSpeech(discardTail = false) {
    // Keep the already open microphone. New audio is buffered for a fresh
    // recognizer and cannot be joined to the abandoned utterance.
    if (this.disposed || !this.on || this.editing) return;
    this.reset(discardTail);
    this.retire(true);
    this.rotating = true;
    void this.open();
  }
  cancelTurn() {
    // Drop all audio and callbacks for this utterance. Only an already
    // listening, authorized microphone may listen for another one.
    if (this.starting && !this.openDuplex) this.end();
    else if (this.on && !this.editing) this.discardUnfinishedSpeech(true);
  }
  typed(text: string) {
    if (this.disposed || !text.trim()) return;
    this.draft(text);
    void this.session.submit(text);
    this.draft("");
  }
  // A server command is scoped to this listening session. Ending a
  // connection, starting an edit, or replacing speech invalidates it.
  captureHangup() {
    if (!this.on || this.disposed) return;
    const captured = this.epoch, stream = this.duplex;
    return () => {
      if (this.epoch !== captured || this.duplex !== stream || !this.on || this.disposed || this.editing ||
          this.buffered || this.rise || this.unconfirmed || this.partial || this.committed || this.activity.active) return;
      this.end();
    };
  }
  end(reason?: ListeningFailure, cancel = true) {
    this.reset();
    this.cloudMic?.reset(true);
    this.on = this.starting = this.rotating = this.editing = false;
    this.agentId = "";
    this.retire(cancel);
    this.silence();
    this.session.listening(false, reason);
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.releaseInvalidation();
    this.end();
  }
}
