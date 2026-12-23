import type { RealtimeProtocol } from "../model-platform/profile.js";
import { ModelError } from "./error.js";
import { OpenAIRealtime } from "./openai-realtime.js";
import { QwenRealtime } from "./qwen-realtime.js";
import type { CancelResponse, RealtimeEvent } from "./realtime-channel.js";

export type RealtimeSettings = {
  instructions: string;
  tools: ReadonlyArray<{ name: string; description: string; parameters: object }>;
  turnDetection?: { silenceMs: number; threshold: number };
};
export type Packet = Record<string, unknown>;

// One codec per socket. Both protocols share an ordered turn, but a picture
// can either belong to the audio buffer or own a separate conversation item.
export interface RealtimeCodec {
  /** Local pacing for optional previews. Never delay a required final observation. */
  readonly previewIntervalMs: number;
  session(config: RealtimeSettings): Packet;
  matches(session: Packet, config: RealtimeSettings, model: string, initialModel?: unknown): boolean;
  response(name: string): Packet;
  cancel(responseID?: string): CancelResponse;
  itemID?(): string;
  imageCarrier?: string;
  image(image: string, id?: string): RealtimeEvent;
  audio(pcm16: Buffer): string;
  finishAudio?(): string | undefined;
  incoming(event: RealtimeEvent): RealtimeEvent | undefined;
  dispose?(): void;
}

export function realtimeCodec(protocol: RealtimeProtocol): RealtimeCodec {
  switch (protocol) {
    case "qwen-omni-realtime": return new QwenRealtime();
    case "openai-realtime": return new OpenAIRealtime();
    default: throw new ModelError("connection", true);
  }
}
