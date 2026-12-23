import { z } from "zod";
import { ModelError } from "./error.js";
import type { RealtimeConnection } from "./managed-model.js";
import { RealtimeChannel, type RealtimeEvent } from "./realtime-channel.js";

const identifier = z.string().regex(/^[!-~]{1,256}$/u);
const capabilities = z.object({
  implementation_level: z.literal("model_native_duplex"),
  supports_input_append: z.literal(true),
  chunk_period_ms: z.literal(1000),
  tool_mode: z.literal("delegate_only"),
  function_call_output_continuation: z.literal("automatic"),
  optional_input_modalities: z.array(z.string()).refine(values => values.includes("video")),
});
const session = z.object({ id: identifier, capabilities });
const call = z.object({
  type: z.literal("function_call"), name: z.literal("delegate"), call_id: identifier, id: identifier,
  arguments: z.string().max(12_000),
});
const question = z.object({ question: z.string().trim().min(1).max(4000) }).strict();
const bytesPerUnit = 32000;

type Options<Picture> = {
  instructions: string;
  picture(): { jpeg: string; source: Picture } | undefined;
  delegate(question: string, picture: Picture, signal: AbortSignal): Promise<string>;
  closed(): void;
};

// vLLM's native request stays open across input units, model replies and
// delegated actions. Completion of a tool's arguments is the dispatch event.
export class VenusDuplex<Picture> {
  private readonly channel: RealtimeChannel;
  private accepted?: string;
  private pendingBytes = 0;
  private latestPicture?: Picture;
  private nextItem?: { response: string; item: z.infer<typeof call> };
  private work = new Map<string, AbortController>();
  private seenCalls = new Set<string>();
  private closing = false;

  constructor(private readonly connection: RealtimeConnection, private readonly options: Options<Picture>) {
    this.channel = new RealtimeChannel(connection);
  }

  get diagnosticTrace() { return this.channel.diagnosticTrace; }

  async open(signal: AbortSignal) {
    signal.throwIfAborted();
    let start!: () => void;
    let reject!: (error: ModelError) => void;
    const ready = new Promise<void>((resolve, fail) => { start = resolve; reject = fail; });
    const abort = () => this.close();
    signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => this.channel.close(new ModelError("timeout")), 12_000);
    timer.unref();
    try {
      this.channel.start({
        opened: () => this.channel.send({ type: "session.update", session: {
          model: this.connection.model, modalities: ["text"], instructions: this.options.instructions,
          input_audio_format: "pcm16", output_audio_format: "pcm16",
          turn_detection: null, input_audio_transcription: null,
          overlap_policy: "listen_only", playback_commit_policy: "ack_only",
          extra_body: { auto_response: true, silence_continuation: false,
            tool_result_timeout_s: 60, function_call_interrupt_policy: "cancel" },
        } }),
        event: event => {
          if (event.type === "session.created") {
            if (this.accepted) throw new ModelError("format");
            const grant = session.safeParse(event.session);
            if (!grant.success) throw new ModelError("connection");
            this.accepted = grant.data.id;
            start();
            return;
          }
          if (event.type === "session.updated") {
            const grant = session.safeParse(event.session);
            if (!grant.success || grant.data.id !== this.accepted) throw new ModelError("connection");
            return;
          }
          this.receive(event);
        },
        closed: error => {
          signal.removeEventListener("abort", abort);
          for (const controller of this.work.values()) controller.abort();
          this.work.clear();
          this.latestPicture = undefined;
          this.nextItem = undefined;
          reject(error);
          if (!this.closing && this.accepted) this.options.closed();
        },
      });
      await ready;
      signal.throwIfAborted();
    } finally { clearTimeout(timer); }
  }

  push(pcm: Buffer) {
    if (!this.accepted || this.closing || this.channel.signal.aborted) return;
    try {
      if (!pcm.length || pcm.length % 2 || pcm.length > 8192) throw new ModelError("format");
      // Split only at the decoder's fixed one-second AV unit. The bytes on
      // both sides stay on the same input timeline with no end-of-turn event.
      const untilBoundary = bytesPerUnit - this.pendingBytes;
      const first = pcm.subarray(0, Math.min(untilBoundary, pcm.length));
      this.append(first);
      if (first.length < pcm.length) this.append(pcm.subarray(first.length));
    } catch (error) { this.channel.close(error); }
  }

  private append(pcm: Buffer) {
    this.pendingBytes += pcm.length;
    const boundary = this.pendingBytes === bytesPerUnit;
    const picture = boundary ? this.options.picture() : undefined;
    if (boundary) {
      this.pendingBytes = 0;
      this.latestPicture = picture?.source;
    }
    this.channel.send({ type: "input_audio_buffer.append", audio: pcm.toString("base64"),
      ...(picture ? { video_frames: [picture.jpeg] } : {}) });
  }

  private receive(event: RealtimeEvent) {
    if (["error", "session.closed", "session.replaced", "session.expired"].includes(event.type))
      throw new ModelError("connection");
    if (!this.accepted) throw new ModelError("format");
    if (event.type === "response.output_item.added" && (event.item as { type?: string } | undefined)?.type === "function_call") {
      const item = call.safeParse(event.item);
      const response = identifier.safeParse(event.response_id);
      if (!item.success || !response.success || this.nextItem) throw new ModelError("format");
      this.nextItem = { response: response.data, item: item.data };
      return;
    }
    if (event.type === "response.function_call_arguments.done") {
      const pending = this.nextItem;
      this.nextItem = undefined;
      if (!pending || pending.response !== event.response_id || pending.item.id !== event.item_id ||
          pending.item.call_id !== event.call_id || pending.item.arguments !== event.arguments ||
          (event.name != null && event.name !== pending.item.name)) throw new ModelError("format");
      this.dispatch(pending.item.call_id, question.parse(JSON.parse(pending.item.arguments)).question);
      return;
    }
    if (event.type === "duplex.function_call.settled") {
      const settled = event.event as { call_id?: unknown } | undefined;
      if (typeof settled?.call_id === "string") this.work.get(settled.call_id)?.abort();
    }
  }

  private dispatch(id: string, request: string) {
    if (this.seenCalls.has(id)) return;
    if (this.seenCalls.size >= 4096) throw new ModelError("size");
    this.seenCalls.add(id);
    const picture = this.latestPicture;
    if (!picture) { this.result(id, "No current window was available."); return; }
    // A new native instruction supersedes previous unfinished instructions.
    for (const [callId, controller] of this.work) {
      if (controller.signal.aborted) continue;
      controller.abort();
      this.channel.send({ type: "function_call.cancel", call_id: callId, reason: "cancelled" });
    }
    const controller = new AbortController();
    this.work.set(id, controller);
    void Promise.resolve().then(async () => {
      let output = "The action was interrupted.";
      if (!controller.signal.aborted) {
        try { output = await this.options.delegate(request, picture, controller.signal); }
        catch { output = "The action could not be completed."; }
      }
      if (!controller.signal.aborted) this.result(id, output.trim().slice(0, 4000) || "No result was available.");
    }).catch(error => this.channel.close(error)).finally(() => this.work.delete(id));
  }

  private result(callId: string, output: string) {
    this.channel.send({ type: "conversation.item.create", item: {
      type: "function_call_output", call_id: callId, output,
    } });
  }

  close() {
    if (this.closing) return;
    this.closing = true;
    try { if (this.accepted) this.channel.send({ type: "session.close" }); }
    catch { /* The socket may already be closed or revoked. */ }
    this.channel.close();
  }
}
