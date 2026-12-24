import { open, lstat, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import type { VoiceItem } from "../model-platform/qwen-live.js";
import { sideDiveDiagnostic, sideDiveErrorFields } from "./diagnostics.js";

const rate = 16000;
const headerBytes = 44;
function header(bytes: number) {
  const data = Buffer.alloc(headerBytes);
  data.write("RIFF");
  data.writeUInt32LE(bytes + 36, 4);
  data.write("WAVEfmt ", 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(rate, 24);
  data.writeUInt32LE(rate * 2, 28);
  data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34);
  data.write("data", 36);
  data.writeUInt32LE(bytes, 40);
  return data;
}

// Tap the authorized panel stream. Never open another device, record system
// sound, or backfill a muted interval with audio from another session.
export class DevMicrophone {
  private pending = Promise.resolve();
  private file?: FileHandle;
  private readonly utterances = new Map<string, VoiceItem>();
  private bytes = 0;
  private closed = false;
  private failed = false;
  private chunks = 0;
  private start?: number;
  private spans: { utcMs: number; offsetSamples: number; samples: number }[] = [];

  constructor(private directory: string, private sessionID: string) {}

  private fail(error: unknown) {
    if (!this.failed) sideDiveDiagnostic("dev_recording.microphone_error", sideDiveErrorFields(error), this.sessionID);
    this.failed = true;
  }

  speech(item: Readonly<VoiceItem>) {
    if (this.closed || this.failed) return;
    const key = item.channel + ":" + item.utterance;
    this.utterances.set(key, { ...item });
  }

  push(pcm: Buffer, endMs: number) {
    if (this.closed || this.failed || !pcm.length || pcm.length % 2 || !Number.isFinite(endMs)) return;
    const data = Buffer.from(pcm);
    const begin = Math.round(endMs - data.length / 32);
    this.pending = this.pending.then(async () => {
      if (this.failed) return;
      if (!this.file) {
        const dir = await lstat(this.directory);
        if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o077)) throw Error("Recording directory changed");
        this.file = await open(join(this.directory, "microphone.wav"), "wx", 0o600);
        await this.file.writeFile(header(0));
        this.start = begin;
        sideDiveDiagnostic("dev_recording.microphone_started", { utcMs: begin }, this.sessionID);
      }
      // AudioWorklet sample counts provide the clock inside a segment. IPC
      // jitter can bunch consecutive packets. Record gaps (mute/reconnect)
      // in the index instead of fabricating speech or losing wall time.
      let span = this.spans.at(-1);
      if (!span || Math.abs(begin - span.utcMs - span.samples / 16) > 160) {
        span = { utcMs: begin, offsetSamples: this.bytes / 2, samples: 0 };
        this.spans.push(span);
      }
      await this.file.writeFile(data);
      span.samples += data.length / 2;
      this.bytes += data.length;
      this.chunks++;
    }).catch(error => this.fail(error)).finally(() => { data.fill(0); });
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    await this.pending;
    if (!this.file) return;
    try {
      await this.file.write(header(this.bytes), 0, headerBytes, 0);
      await this.file.close();
      const track = { file: "microphone.wav", encoding: "pcm_s16le", sampleRate: rate, channels: 1,
        firstSampleAtMs: this.start, samples: this.bytes / 2, spans: this.spans, incomplete: this.failed,
        ...(this.utterances.size && { utterances: [...this.utterances.values()] }) };
      await writeFile(join(this.directory, "microphone.json"), JSON.stringify(track), { flag: "wx", mode: 0o600 });
      sideDiveDiagnostic("dev_recording.microphone_saved", { chunks: this.chunks, segments: this.spans.length,
        durationMs: Math.round(this.bytes / 32), incomplete: this.failed }, this.sessionID);
    } catch (error) {
      this.fail(error);
      await this.file.close().catch(() => {});
    }
  }
}
