import { createHash } from "node:crypto";
import { ModelError } from "./error.js";
import type { RealtimeConnection } from "./managed-model.js";
import { RealtimeChannel, type RealtimeEvent as Event } from "./realtime-channel.js";
import { realtimeCodec, type Packet, type RealtimeCodec, type RealtimeSettings } from "./realtime-protocol.js";

function requireEvent(ok: unknown): asserts ok {
  if (!ok) throw new ModelError("format");
}
function object(value: unknown): Packet {
  requireEvent(value && typeof value === "object" && !Array.isArray(value));
  return value as Packet;
}
function identifier(value: unknown): string {
  requireEvent(typeof value === "string" && value.length && value.length <= 256);
  return value;
}
function channel<T>() {
  let resolve!: (v: T) => void, reject!: (e: ModelError) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
type Channel<T> = ReturnType<typeof channel<T>>;
type Media = {
  spoken: boolean;
  images?: Set<string>;
  announced?: string;
  message: boolean;
  committed?: boolean;
  itemID?: string;
  receipt?: Channel<void>;
};
export type RealtimeReply = { responseID: string; tokens?: number } & (
  | { kind: "tool"; name: string; callID: string; arguments: string }
  | { kind: "text"; text: string }
);
type Generation = {
  name: string;
  receipt?: Channel<RealtimeReply>;
  id?: string;
  item?: string;
  call?: string;
  kind?: "text" | "tool";
  fragment?: string;
  final?: Event;
};

const fingerprint = (text: string) => createHash("sha256").update(text).digest("hex");

// Audio can produce a user item before commit. A user text item has its
// own acknowledgement, independent of both the audio and the previous
// tool result. None of these events can authorize a model action.
export class RealtimeSession {
  private readonly handshake = channel<void>();
  private session?: string;
  private initialModel?: unknown;
  private configured = false;
  private changing?: Channel<void>;
  private media?: Media;
  private text?: { id?: string; digest: string; receipt: Channel<void> };
  private tool?: { id?: string; call: string; digest: string; receipt: Channel<void> };
  private generation?: Generation;
  private pendingCall?: string;
  private automatic?: Channel<void>;
  readonly automaticReply?: Promise<void>;
  private speechStarted = false;
  private speechStopped = false;
  private seen = new Set<string>();
  private events = 0;
  private stopped?: ModelError;
  private readonly channel: RealtimeChannel;
  private readonly codec: RealtimeCodec;

  constructor(
    private options: RealtimeConnection,
    private config: RealtimeSettings,
    private vad?: {
      tool: string;
      allowManual?: boolean;
      started(): void;
      stopped(): void;
      completed(reply: RealtimeReply): void;
    },
  ) {
    requireEvent(!!vad === !!config.turnDetection && (!vad || config.tools.some(t => t.name === vad.tool)));
    this.codec = realtimeCodec(options.protocol);
    this.channel = new RealtimeChannel(options);
    this.active();
    if (vad) {
      // In VAD mode the service, not the caller, starts generation. Install
      // a listener before the first packet, including before local ASR ends.
      this.automatic = channel<void>();
      this.automaticReply = this.automatic.promise.catch(() => undefined);
    }
    this.channel.start({
      event: event => {
        if (++this.events > 2048) throw new ModelError("size");
        const normalized = this.codec.incoming(event);
        if (normalized) this.receive(normalized);
      },
      closed: error => this.close(error),
    });
  }

  get previewIntervalMs() { return this.codec.previewIntervalMs; }
  get speaking() { return this.media?.spoken === true; }
  get ready() { return this.handshake.promise; }
  get closed() { return !!this.stopped; }
  get signal() { return this.channel.signal; }
  active() { this.channel.active(); }
  private unique(value: unknown) {
    const key = identifier(value);
    requireEvent(!this.seen.has(key));
    this.seen.add(key);
    return key;
  }
  private send(type: string, fields: Packet = {}) {
    this.channel.send({ type, ...fields });
  }
  // A silent gateway must not keep an unconfirmed media item or tool
  // result live until the entire session expires. A timeout closes this
  // conversation, never resubmits the original operation.
  private acknowledgement<T>(receipt: Channel<T>) {
    const timer = setTimeout(() => this.close(new ModelError("timeout")), 15_000);
    timer.unref();
    return receipt.promise.finally(() => clearTimeout(timer));
  }
  // Install each receipt before writing, even for a synchronous transport.
  private request<T>(receipt: Channel<T>, type: string, fields?: Packet) {
    try { this.send(type, fields); } catch (e) { this.close(e); }
    return type === "conversation.item.create" || type === "input_audio_buffer.commit"
      ? this.acknowledgement(receipt) : receipt.promise;
  }
  private mediaInput(spoken: boolean) {
    this.active();
    requireEvent(this.configured && !this.changing && !this.generation && !this.tool && !this.text &&
      (!this.vad || (spoken && !this.speechStopped)));
    const m: Media = this.media ??= { spoken, message: false };
    requireEvent(m.spoken === spoken && !m.receipt);
  }
  audio(pcm16: Buffer) {
    this.mediaInput(true);
    requireEvent(pcm16.length > 0 && pcm16.length % 2 === 0 && pcm16.length <= 8192);
    this.send("input_audio_buffer.append", { audio: this.codec.audio(pcm16) });
  }
  beginImages() {
    requireEvent(!this.media);
    this.mediaInput(false);
    if (this.codec.imageCarrier) this.send("input_audio_buffer.append", { audio: this.codec.imageCarrier });
  }
  image(image: string) {
    const m = this.media;
    requireEvent(m && !m.receipt && (!this.vad || (this.speechStarted && !this.speechStopped)));
    const id = this.codec.itemID?.();
    if (id) (m.images ??= new Set()).add(id);
    this.channel.send(this.codec.image(image, id));
  }
  commit() {
    this.active();
    const m = this.media;
    requireEvent(!this.vad && m && !m.receipt);
    if (!m.spoken && !this.codec.imageCarrier) {
      // Independent picture items have no audio buffer to commit. The
      // barrier still waits for every exact image ID before generation.
      requireEvent(m.images);
      const receipt = m.receipt = channel<void>();
      m.committed = true;
      this.finishMedia(m);
      return this.acknowledgement(receipt);
    }
    const tail = this.codec.finishAudio?.();
    if (tail) this.send("input_audio_buffer.append", { audio: tail });
    return this.request(m.receipt = channel<void>(), "input_audio_buffer.commit");
  }
  // Submit the authenticated host's initial context as native user text.
  // If audio or pictures are open, commit them first on the ordered wire.
  // Wait for BOTH acknowledgements before permitting a single generation.
  async submit(text: string) {
    this.active();
    requireEvent(!this.vad && this.configured && !this.changing && !this.generation &&
      !this.text && !this.tool && !this.pendingCall && !this.media?.receipt && text.length);
    if (Buffer.byteLength(text) > 280000) throw new ModelError("size");
    const media = this.media && this.commit();
    if (this.closed) return media;
    const receipt = channel<void>();
    const id = this.codec.itemID?.();
    this.text = { id, digest: fingerprint(text), receipt };
    const created = this.request(receipt, "conversation.item.create", {
      item: { id, type: "message", role: "user", content: [{ type: "input_text", text }] },
    });
    await Promise.all([media, created]);
    this.active();
  }
  async manual(config: RealtimeSettings, tool: string) {
    this.active();
    requireEvent(this.vad?.allowManual && this.speechStopped && this.configured &&
      !this.media && !this.text && !this.tool && !this.generation && !this.changing);
    requireEvent(!config.turnDetection && config.tools.length === 1 && config.tools[0].name === identifier(tool));
    this.config = config;
    const ready = this.changing = channel<void>();
    const timer = setTimeout(() => this.close(new ModelError("timeout")), 5000);
    try {
      await this.request(ready, "session.update", { session: this.codec.session(config) });
      this.active();
    } finally {
      clearTimeout(timer);
    }
  }
  report(call: string, output: string, retiring = false) {
    this.active();
    // A detached, report-only connection will never commit its passive
    // images. Do not split an utterance or an outstanding media commit.
    requireEvent(!this.vad && this.configured && !this.text && !this.tool && !this.generation &&
      (!this.media || (retiring && !this.media.spoken && !this.media.receipt)));
    requireEvent(call === this.pendingCall);
    const id = this.codec.itemID?.();
    this.tool = { id, call, digest: fingerprint(output), receipt: channel<void>() };
    return this.request(this.tool.receipt, "conversation.item.create", {
      item: { id, type: "function_call_output", call_id: call, output },
    });
  }
  generate(name: Generation["name"]) {
    this.active();
    requireEvent(!this.vad && this.configured && !this.media && !this.text && !this.tool && !this.generation);
    requireEvent(!this.pendingCall && this.config.tools.some(t => t.name === name));
    const receipt = channel<RealtimeReply>();
    this.generation = { name, receipt };
    return this.request(receipt, "response.create", this.codec.response(name));
  }
  private finishMedia(m: Media) {
    if (!m.committed || m.images?.size) return;
    if (this.vad) requireEvent(this.speechStarted && this.speechStopped && m.itemID);
    // When an item ID is supplied the message and commit must agree. They
    // are delivered in either order, including after the last audio packet.
    if (m.itemID != null) {
      if (!m.message) return;
      requireEvent(m.announced === m.itemID);
    }
    if (m.announced) this.unique(m.announced);
    this.media = undefined;
    if (this.automatic) {
      requireEvent(!this.generation);
      requireEvent(this.vad);
      this.generation = { name: this.vad.tool };
    } else {
      requireEvent(m.receipt);
      m.receipt.resolve();
    }
  }
  private item(value: unknown) {
    const item = object(value);
    if (item.type === "function_call_output") {
      const pending = this.tool;
      requireEvent(pending && (!pending.id || pending.id === item.id) && item.call_id === pending.call && item.status === "completed" &&
        (item.role == null || item.role === "tool") &&
        (item.output === undefined || (typeof item.output === "string" && fingerprint(item.output) === pending.digest)));
      if (pending.id) this.unique(item.id);
      this.pendingCall = undefined;
      this.tool = undefined;
      pending.receipt.resolve();
    } else if (item.type === "message" && item.role === "user") {
      const content = item.content;
      if (Array.isArray(content) && content.some(part => part?.type === "input_text")) {
        const pending = this.text;
        requireEvent(pending && (!pending.id || pending.id === item.id) && item.status === "completed" && item.call_id == null &&
          content.length === 1 && typeof content[0].text === "string" &&
          fingerprint(content[0].text) === pending.digest);
        if (item.id != null) this.unique(item.id);
        this.text = undefined;
        pending.receipt.resolve();
        return;
      }
      const m = this.media;
      if (m?.images && typeof item.id === "string" && m.images.has(item.id)) {
        requireEvent(item.status === "completed" && item.call_id == null &&
          Array.isArray(content) && content.length === 1 && content[0]?.type === "input_image");
        this.unique(item.id);
        m.images.delete(item.id);
        this.finishMedia(m);
        return;
      }
      requireEvent(m && (m.spoken || this.codec.imageCarrier) && !m.message && item.call_id == null &&
        (!this.codec.itemID || (Array.isArray(content) && content[0]?.type === "input_audio")) &&
        (item.status == null || item.status === "in_progress" || item.status === "completed"));
      m.message = true;
      if (item.id != null) m.announced = identifier(item.id);
      this.finishMedia(m);
    } else {
      const g = this.generation;
      requireEvent(g?.id);
      this.bindOutput(g, item);
    }
  }
  private bindOutput(g: Generation, item: Packet) {
    requireEvent(item.role == null || item.role === "assistant");
    if (item.id != null) g.item = this.bind(g.item, item.id);
    if (item.type === "function_call") {
      requireEvent(g.kind !== "text" && (!item.name || item.name === g.name));
      g.kind = "tool";
      if (item.call_id != null) g.call = this.bind(g.call, item.call_id);
    } else {
      requireEvent(item.type === "message" && item.role === "assistant" && g.kind !== "tool");
      g.kind = "text";
    }
  }
  private bind(previous: string | undefined, value: unknown) {
    const key = identifier(value);
    requireEvent(previous == null || previous === key);
    return key;
  }
  private fragment(g: Generation, e: Event) {
    requireEvent(g.id && e.response_id === g.id && !g.final);
    const kind = e.type.startsWith("response.text.") ? "text" : "tool";
    requireEvent(g.kind == null || g.kind === kind);
    g.kind = kind;
    if (e.output_index != null) requireEvent(e.output_index === 0);
    if (e.item_id != null) g.item = this.bind(g.item, e.item_id);
    if (kind === "tool") {
      if (e.call_id != null) g.call = this.bind(g.call, e.call_id);
      if (e.name != null) requireEvent(e.name === g.name);
    }
    if (e.type.endsWith(".delta")) {
      requireEvent(typeof e.delta === "string");
      g.fragment = (g.fragment ?? "") + e.delta;
      if (g.fragment.length > (kind === "tool" ? 48000 : 12000)) throw new ModelError("size");
    } else {
      const value = kind === "tool" ? e.arguments : e.text;
      requireEvent(typeof value === "string" && (g.fragment == null || g.fragment === value));
      g.final = e;
    }
  }
  private receive(e: Event) {
    if (e.type === "error") throw new ModelError("connection");
    if (e.type === "session.created") {
      requireEvent(!this.session);
      const session = object(e.session);
      this.session = identifier(session.id);
      this.initialModel = session.model;
      this.send("session.update", { session: this.codec.session(this.config) });
      return;
    }
    if (e.type === "session.updated") {
      const session = object(e.session);
      if (!this.session || (this.configured && !this.changing) || session.id !== this.session ||
          !this.codec.matches(session, this.config, this.options.model, this.initialModel))
        throw new ModelError("connection");
      this.initialModel = session.model ?? this.initialModel;
      if (this.changing) {
        this.vad = undefined;
        this.automatic = undefined;
        this.changing.resolve();
        this.changing = undefined;
        return;
      }
      this.configured = true;
      this.handshake.resolve();
      return;
    }
    const g = this.generation;
    switch (e.type) {
      case "conversation.item.created":
        this.item(e.item);
        break;
      case "input_audio_buffer.speech_started":
      case "input_audio_buffer.speech_stopped": {
        if (!this.vad) break;
        const m = this.media;
        requireEvent(m?.spoken && !m.committed && !this.speechStopped);
        if (e.item_id != null) m.itemID = this.bind(m.itemID, e.item_id);
        if (e.type === "input_audio_buffer.speech_started") {
          requireEvent(!this.speechStarted);
          this.speechStarted = true;
          this.vad.started();
        } else {
          requireEvent(this.speechStarted && e.reason !== "turn_invalid");
          this.speechStopped = true;
          this.vad.stopped();
        }
        break;
      }
      case "input_audio_buffer.committed": {
        const m = this.media;
        requireEvent(m && (m.spoken || this.codec.imageCarrier) && (this.vad ? this.speechStopped : m.receipt) && !m.committed);
        m.committed = true;
        if (e.item_id != null) m.itemID = this.bind(m.itemID, e.item_id);
        this.finishMedia(m);
        break;
      }
      case "response.created":
        requireEvent(g && !g.id);
        g.id = this.unique(object(e.response).id);
        break;
      case "response.output_item.added":
      case "response.output_item.done": {
        requireEvent(g?.id && e.response_id === g.id && (e.output_index == null || e.output_index === 0));
        const output = object(e.item);
        this.bindOutput(g, output);
        if (e.type === "response.output_item.done" && output.status != null)
          requireEvent(output.status === "completed");
        break;
      }
      case "response.function_call_arguments.delta":
      case "response.function_call_arguments.done":
      case "response.text.delta":
      case "response.text.done":
      case "response.output_text.delta":
      case "response.output_text.done":
        requireEvent(g);
        this.fragment(g, e.type.startsWith("response.output_text.")
          ? { ...e, type: e.type.replace("response.output_text.", "response.text.") } : e);
        break;
      case "response.done": {
        requireEvent(g?.id && g.final);
        const response = object(e.response);
        requireEvent(response.id === g.id && response.status === "completed" &&
          Array.isArray(response.output) && response.output.length === 1);
        const output = object(response.output[0]);
        this.bindOutput(g, output);
        if (output.status != null) requireEvent(output.status === "completed");
        const tokens = response.usage === undefined ? undefined : object(response.usage).total_tokens;
        requireEvent(tokens === undefined || (typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens >= 0));
        const responseID = g.id;
        let reply: RealtimeReply;
        if (g.kind === "tool") {
          // GA may only provide the function name on the completed output.
          // The argument stream, final call ID and sole output must agree.
          requireEvent(g.final.type === "response.function_call_arguments.done" && output.name === g.name &&
            output.call_id === g.final.call_id && typeof output.arguments === "string" &&
            output.arguments.length <= 48000 && output.arguments === g.final.arguments);
          const callID = this.pendingCall = this.unique(output.call_id);
          reply = { responseID, tokens, kind: "tool", name: g.name, callID, arguments: output.arguments };
        } else {
          const content = output.content;
          requireEvent(g.final.type === "response.text.done" && output.status === "completed" &&
            Array.isArray(content) && content.length === 1);
          const part = object(content[0]);
          requireEvent((part.type === "text" || part.type === "output_text") &&
            typeof part.text === "string" && part.text.length <= 12000 && part.text === g.final.text);
          reply = { responseID, tokens, kind: "text", text: part.text };
        }
        this.generation = undefined;
        this.events = 0;
        if (g.receipt) g.receipt.resolve(reply);
        else {
          // The provider can finish before local ASR. Validate its one
          // read-only reply now, without retaining the raw event on the wire.
          requireEvent(this.vad && this.automatic);
          this.vad.completed(reply);
          this.automatic.resolve();
        }
        break;
      }
      default:
        // Telemetry, rate limits and transcript updates are not receipts.
        if (e.response_id != null) requireEvent(g?.id && g.id === e.response_id);
    }
  }
  close(error?: unknown) {
    if (this.stopped) return;
    const failure = this.stopped = error instanceof ModelError ? error : new ModelError("connection");
    const discard = this.generation ? this.codec.cancel(this.generation.id)
      : this.media && (this.media.spoken || this.codec.imageCarrier) &&
        !this.media.receipt && !this.media.committed ? { type: "input_audio_buffer.clear" } as const : undefined;
    this.codec.dispose?.();
    // A normal panel close still releases all pending promises. Do not
    // manufacture a provider failure in the transport diagnostics.
    this.channel.close(error, discard);
    this.handshake.reject(failure);
    this.changing?.reject(failure);
    this.text?.receipt.reject(failure);
    this.tool?.receipt.reject(failure);
    this.media?.receipt?.reject(failure);
    this.generation?.receipt?.reject(failure);
    this.automatic?.reject(failure);
    this.generation = undefined;
    this.pendingCall = undefined;
    this.media = undefined;
    this.text = undefined;
    this.tool = undefined;
  }
}
