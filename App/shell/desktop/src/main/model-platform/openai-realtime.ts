import { randomUUID } from "node:crypto";
import { ModelError } from "./error.js";
import type { RealtimeEvent } from "./realtime-channel.js";
import type { Packet, RealtimeCodec, RealtimeSettings } from "./realtime-protocol.js";

// The desktop captures signed mono PCM at 16 kHz. Work in 48 kHz ticks:
// consecutive input samples are three ticks apart, output samples two.
// Carry the fractional position across packets, including odd sample counts.
class Pcm24 {
  private previous?: number;
  private phase = 2;

  push(bytes: Buffer) {
    const out = Buffer.allocUnsafe((Math.ceil(bytes.length * 0.75) + 1) * 2);
    let offset = 0;
    for (let at = 0; at < bytes.length; at += 2) {
      const value = bytes.readInt16LE(at);
      if (this.previous == null) {
        offset = out.writeInt16LE(value, offset);
      } else {
        while (this.phase <= 3) {
          const sample = this.previous + (value - this.previous) * this.phase / 3;
          offset = out.writeInt16LE(Math.round(sample), offset);
          this.phase += 2;
        }
        this.phase -= 3;
      }
      this.previous = value;
    }
    const encoded = out.toString("base64", 0, offset);
    out.fill(0);
    return encoded;
  }

  finish() {
    const last = this.previous;
    this.reset();
    if (last == null) return;
    // The final output timestamp falls between the last sample and EOF.
    const tail = Buffer.alloc(2);
    tail.writeInt16LE(last);
    return tail.toString("base64");
  }

  reset() { this.previous = undefined; this.phase = 2; }
}

export class OpenAIRealtime implements RealtimeCodec {
  // Independent image items can reflect a short UI transition before the
  // action returns. Keep the same per-turn frame and byte ceilings.
  readonly previewIntervalMs = 500;
  private readonly pcm = new Pcm24();
  private readonly added = new Set<string>();

  session({ instructions, tools, turnDetection }: RealtimeSettings) {
    return {
      type: "realtime", instructions, output_modalities: ["text"],
      tools: tools.map(tool => ({ type: "function", ...tool })),
      tool_choice: "required",
      audio: { input: {
        format: { type: "audio/pcm", rate: 24000 },
        turn_detection: turnDetection ? {
          type: "server_vad", silence_duration_ms: turnDetection.silenceMs,
          threshold: turnDetection.threshold, create_response: true,
        } : null,
      } },
    };
  }

  matches(session: Packet, config: RealtimeSettings, model: string, initialModel?: unknown) {
    // The authenticated proxy fixes the deployment. The service can resolve
    // its alias in session.created. It cannot switch models on an update.
    const binding = initialModel ?? model;
    const input = (session.audio as { input?: {
      format?: { type?: string; rate?: number };
      turn_detection?: { type?: string; create_response?: boolean } | null;
    } } | undefined)?.input;
    const tools = session.tools;
    return session.type === "realtime" && typeof binding === "string" && !!binding && session.model === binding &&
      Array.isArray(session.output_modalities) && session.output_modalities.length === 1 &&
      session.output_modalities[0] === "text" && input?.format?.type === "audio/pcm" && input.format.rate === 24000 &&
      (config.turnDetection ? input.turn_detection?.type === "server_vad" && input.turn_detection.create_response !== false
        : input.turn_detection === null) &&
      Array.isArray(tools) && tools.length === config.tools.length &&
      config.tools.every(expected => tools.some(t => t?.type === "function" && t.name === expected.name));
  }

  response(name: string) {
    return { response: { output_modalities: ["text"], tool_choice: { type: "function", name } } };
  }
  cancel(responseID?: string) {
    return { type: "response.cancel", response_id: responseID } as const;
  }
  itemID() { return "it_" + randomUUID().replaceAll("-", "").slice(0, 28); }
  image(image: string, id?: string) {
    return { type: "conversation.item.create", item: {
      id, type: "message", role: "user",
      content: [{ type: "input_image", image_url: "data:image/jpeg;base64," + image }],
    } };
  }
  audio(bytes: Buffer) { return this.pcm.push(bytes); }
  finishAudio() { return this.pcm.finish(); }
  dispose() { this.pcm.reset(); this.added.clear(); }

  incoming(event: RealtimeEvent) {
    if (event.type === "input_audio_buffer.committed") {
      if (!event.item_id) throw new ModelError("format");
      this.pcm.reset();
    }
    if (event.type === "conversation.item.created") throw new ModelError("format");
    if (event.type !== "conversation.item.added" && event.type !== "conversation.item.done") return event;
    const item = event.item as Packet | undefined;
    if (!item || typeof item.id !== "string" || !item.id || item.id.length > 256) throw new ModelError("format");
    // Generated items are tied to response IDs by response.output_item.*.
    // They cannot serve as acknowledgements for client-created content.
    if (item.type === "function_call" || item.role === "assistant") return;
    const added = event.type === "conversation.item.added";
    // An added item without a terminal status is not yet an acknowledgement.
    // Wait for item.done instead of synthesizing successful delivery.
    if (added && (item.status == null || item.status === "in_progress")) return;
    if (item.type === "message" && (item.role !== "user" || !Array.isArray(item.content) ||
        item.content.length !== 1 || !["input_audio", "input_text", "input_image"].includes(item.content[0]?.type)))
      throw new ModelError("format");
    if (item.status != null && item.status !== "completed") throw new ModelError("format");
    if (!added && this.added.delete(item.id)) return;
    if (added) this.added.add(item.id);
    return { ...event, type: "conversation.item.created", item: { ...item, status: "completed" } };
  }
}
