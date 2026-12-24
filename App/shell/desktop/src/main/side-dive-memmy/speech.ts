import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import WebSocket from "ws";
import type { SpeechSocket } from "../speech-session.js";
import { websocket, type Account } from "./models.js";
import type { Endpoint } from "./settings.js";

/** Adapt only transport framing. The original SideDive recorder, VAD handoff,
 * interruption, partial/final transcript and cancellation paths stay intact. */
export class SpeechStream extends EventEmitter implements SpeechSocket {
  private readonly socket: WebSocket;
  private readonly qwen: boolean;
  private readonly completed = new Set<string>();
  private closed = false;
  private started = false;
  constructor(
    target: Account | Endpoint,
    private readonly current: () => boolean,
  ) {
    super();
    this.qwen = "model" in target;
    const ws = (this.socket =
      "model" in target
        ? websocket(target.url, target.key, target.model)
        : websocket(target.asrUrl, target.credential, undefined, target.region));
    ws.once("unexpected-response", (_, res) => {
      res.destroy();
      if (!this.closed) this.emit("upgrade-failed", res.statusCode ?? 500, "");
      this.close();
    });
    ws.once("open", () => {
      if (!this.current() || this.closed) return this.close();
      this.emit("open");
    });
    ws.on("message", (raw, binary) => {
      if (!this.current() || this.closed) return this.close();
      if (binary) return;
      try {
        this.receive(JSON.parse(raw.toString()));
      } catch {
        this.event("error", undefined, "upstream_error");
        this.close();
      }
    });
    ws.once("error", () => {
      if (!this.closed) this.emit("error", new Error("speech unavailable"));
    });
    ws.once("close", () => {
      this.closed = true;
      this.emit("close");
    });
  }
  private event(type: string, text?: string, code?: string) {
    if (this.closed) return;
    if (type === "started") {
      if (this.started) return;
      this.started = true;
    }
    this.emit("message", JSON.stringify({ type, text, code }), false);
  }
  private receive(data: Record<string, unknown>) {
    // An explicit empty revision retracts text. A missing or malformed
    // field cannot retract it or retire the ID of a later valid sentence.
    if ((data.type === "partial" || data.type === "sentence") && typeof data.text !== "string") return;
    const text = typeof data.text === "string" ? data.text : "";
    if (data.type === "error" || data.type === "conversation.item.input_audio_transcription.failed") {
      this.event("error", undefined, "asr_unavailable");
      return;
    }
    const id = this.qwen ? data.item_id : data.sentenceId;
    const key = id == null ? undefined : String(id);
    if (key && this.completed.has(key)) return;
    if (data.type === "session.updated" || data.type === "ready") this.event("started");
    if (data.type === "finished" || data.type === "session.finished") this.event("finished");
    if (data.type === "partial") this.event("partial", text);
    if (data.type === "conversation.item.input_audio_transcription.text")
      this.event("partial", text + (typeof data.stash === "string" ? data.stash : ""));
    if (data.type === "sentence" || data.type === "conversation.item.input_audio_transcription.completed") {
      if (key) this.completed.add(key);
      this.event("final", typeof data.transcript === "string" ? data.transcript : text);
    }
  }
  send(data: string | Buffer) {
    if (this.closed) return;
    if (
      !this.current() ||
      this.socket.readyState !== WebSocket.OPEN ||
      this.socket.bufferedAmount > 1048576
    ) {
      this.close();
      return;
    }
    if (typeof data !== "string") {
      this.socket.send(
        this.qwen
          ? JSON.stringify({
              event_id: randomUUID(),
              type: "input_audio_buffer.append",
              audio: data.toString("base64"),
            })
          : data,
      );
      return;
    }
    const start = JSON.parse(data).type === "start";
    if (!this.qwen) {
      this.socket.send(JSON.stringify(start ? { type: "start", sampleRate: 16000 } : { type: "finish" }));
      // Memmy sends "ready" from its bridge immediately after the socket opens.
      this.event("started");
    } else {
      this.socket.send(
        JSON.stringify(
          start
            ? {
                event_id: randomUUID(),
                type: "session.update",
                session: {
                  modalities: ["text"],
                  input_audio_format: "pcm",
                  sample_rate: 16000,
                  turn_detection: { type: "server_vad", threshold: 0, silence_duration_ms: 400 },
                },
              }
            : { event_id: randomUUID(), type: "session.finish" },
        ),
      );
    }
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.socket.readyState === WebSocket.CONNECTING) this.socket.terminate();
    else this.socket.close();
  }
}
