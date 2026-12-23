import { ModelError } from "./error.js";
import type { RealtimeEvent } from "./realtime-channel.js";
import type { Packet, RealtimeCodec, RealtimeSettings } from "./realtime-protocol.js";

// The image buffer needs an audio timeline even for a picture-only item.
const carrier = Buffer.alloc(6400).toString("base64");

export class QwenRealtime implements RealtimeCodec {
  constructor(private readonly liveMode?: "semantic_vad" | "server_vad", private readonly silenceMs?: number) {}

  // Omni uses the audio timeline and recommends one video frame per second.
  readonly previewIntervalMs = 1000;
  readonly imageCarrier = carrier;
  session({ instructions, tools, turnDetection }: RealtimeSettings) {
    return {
      modalities: ["text"], instructions,
      tools: tools.map(fn => ({ type: "function", function: fn })),
      ...(this.liveMode ? { input_audio_transcription: { model: "qwen3-asr-flash-realtime" } } : {}),
      turn_detection: this.liveMode ? { type: this.liveMode,
        ...(this.liveMode === "server_vad" && this.silenceMs && { silence_duration_ms: this.silenceMs }) } : turnDetection ? {
        type: "server_vad", silence_duration_ms: turnDetection.silenceMs, threshold: turnDetection.threshold,
      } : null,
      audio: { input: { format: { type: "pcm", sample_rate: 16000, sample_format: "s16le",
        channels: 1, packing: "interleaved", channel_layout: "mono" } } },
      video: { input: { representation_compact: "none" } },
    };
  }
  matches(session: Packet, config: RealtimeSettings, model: string, initialModel?: unknown) {
    // A compatible gateway can resolve a deployment alias on creation.
    // An update must preserve that resolution throughout the conversation.
    const resolved = initialModel ?? model;
    if (typeof resolved !== "string" || !resolved.trim() ||
        (session.model ?? initialModel) !== resolved) return false;
    if (session.modalities != null && (!Array.isArray(session.modalities) ||
        session.modalities.length !== 1 || session.modalities[0] !== "text")) return false;
    if (this.liveMode) {
      const detection = session.turn_detection;
      if (!detection || typeof detection !== "object" || !("type" in detection) ||
          detection.type !== this.liveMode) return false;
      const transcript = session.input_audio_transcription;
      // Older relays erase the optional selector, leaving an empty object.
      if (transcript != null && (typeof transcript !== "object" || Array.isArray(transcript) ||
          ("model" in transcript && transcript.model !== "qwen3-asr-flash-realtime"))) return false;
    } else if (!config.turnDetection && session.turn_detection != null) return false;
    const tools = session.tools;
    return tools == null || (Array.isArray(tools) && tools.length === config.tools.length &&
      config.tools.every(expected => tools.some(t => (t?.function?.name ?? t?.name) === expected.name)));
  }
  response() { return {}; }
  cancel() { return { type: "response.cancel" } as const; }
  image(image: string) { return { type: "input_image_buffer.append", image }; }
  audio(bytes: Buffer) { return bytes.toString("base64"); }
  incoming(event: RealtimeEvent) {
    if (event.type === "response.function_call_arguments.done" && !event.name) throw new ModelError("format");
    return event;
  }
}
