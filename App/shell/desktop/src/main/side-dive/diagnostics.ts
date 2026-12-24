import { randomUUID } from "node:crypto";
import { isAbsolute, join } from "node:path";
import { createRotatingWriter, type RotatingWriter } from "./rotating-log-file.js";
import { ModelError } from "../model-platform/error.js";

// Only internal session and ordinal identifiers cross this boundary.
// The cancellation scope is unique to a delegate and is never serialized.
export const voiceRequestTrace = new WeakMap<AbortSignal, {
  voiceTrace: string; delegate: number; utterance?: number; channel?: string;
}>();
// Keep transcript text out of diagnostic fields, including accidental spreads.
export type VoiceEvidence = Readonly<{
  items?: readonly import("../model-platform/qwen-live.js").VoiceItem[];
  transcript?: string;
  preceding?: readonly import("../model-platform/qwen-live.js").SpeechFragment[];
}>;
export const voiceEvidence = new WeakMap<AbortSignal, VoiceEvidence>();

type Field = string | number | boolean | null | undefined;
const atom = /^[a-zA-Z0-9_.:-]{1,120}$/;
const osCodes = new Set([
  "EACCES", "EAGAIN", "ECONNABORTED", "ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENOENT",
  "ENETDOWN", "ENETUNREACH", "ENOTFOUND", "EPIPE", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_SOCKET", "ABORT_ERR",
]);
let writer: RotatingWriter | undefined;
let runtime: string | undefined;
let sequence = 0;
let scheduled = false;
let dropped = 0;
const pending: string[] = [];

function flush() {
  scheduled = false;
  const skipped = dropped;
  dropped = 0;
  if (skipped) pending.push(JSON.stringify({ time: new Date().toISOString(), runtime, pid: process.pid,
    seq: ++sequence, stage: "log.overflow", dropped: skipped }));
  if (pending.length) writer?.write(pending.splice(0).join("\n") + "\n");
}

function diagnosticsRoot() {
  const root = process.env.MEMMATE_TEST_PROFILE_ROOT;
  return process.env.MEMMATE_SIDE_DIVE_DIAGNOSTICS === "1" && root && isAbsolute(root) ? root : undefined;
}

// For the local diagnostic profile only. Accumulate two seconds of statistics
// from already submitted mono PCM16. Never retain a buffer, detect speech,
// change a packet or decide when the model gets to answer.
export function sideDiveInputMeter() {
  if (!diagnosticsRoot()) return;
  let samples = 0, packets = 0, peak = 0, squares = 0, clipped = 0, maxGapMs = 0;
  let previous: number | undefined;
  const db = (value: number) => value ? Math.round(20 * Math.log10(value / 32768)) : null;
  function flush() {
    if (!samples) return;
    const result = { packets, durationMs: Math.round(samples / 16), maxGapMs, clipped,
      peakDbfs: db(peak), rmsDbfs: db(Math.sqrt(squares / samples)) };
    samples = packets = peak = squares = clipped = maxGapMs = 0;
    return result;
  }
  return {
    add(pcm: Buffer) {
      const now = performance.now();
      if (previous != null) maxGapMs = Math.max(maxGapMs, Math.round(now - previous));
      previous = now;
      packets++;
      for (let i = 0; i + 1 < pcm.length; i += 2) {
        const value = pcm.readInt16LE(i);
        if (value === -32768 || value === 32767) clipped++;
        peak = Math.max(peak, Math.abs(value));
        squares += value * value;
        samples++;
      }
      if (samples >= 32000) return flush();
    },
    flush,
  };
}

export function sideDiveDiagnostic(stage: string, fields?: Record<string, Field>, trace?: string): void {
  const root = diagnosticsRoot();
  if (!root) return;
  try {
    if (!writer) {
      runtime = randomUUID();
      writer = createRotatingWriter({
        filePath: join(root, "logs", "side-dive-diagnostics.jsonl"), maxSize: 2 * 1024 * 1024, maxFiles: 3, mode: 0o600,
      });
      process.once("exit", flush);
    }
    if (pending.length >= 256) { dropped++; return; }
    const safe = Object.fromEntries(Object.entries(fields ?? {}).filter(([key, value]) => atom.test(key) &&
      (value === null || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value)) ||
        (typeof value === "string" && atom.test(value)))));
    pending.push(JSON.stringify({
      ...safe, time: new Date().toISOString(), runtime, pid: process.pid, seq: ++sequence,
      stage, ...(trace && atom.test(trace) ? { trace } : {}),
    }));
    if (!scheduled) {
      scheduled = true;
      setImmediate(flush);
    }
  } catch {
    // Diagnostics never gate screen capture, input, or a model request.
  }
}

export function sideDiveErrorFields(error: unknown): Record<string, string | number | boolean | undefined> {
  if (error instanceof ModelError) return { reason: error.reason, notStarted: error.notStarted };
  if (!(error instanceof Error)) return { reason: "unknown_error" };
  if (error.name === "AbortError") return { reason: "aborted" };
  if (error.name === "TimeoutError") return { reason: "timeout" };
  const code = ("code" in error ? error.code : undefined) ??
    (error.cause instanceof Error && "code" in error.cause ? error.cause.code : undefined);
  return { reason: "internal_error", code: typeof code === "string" && osCodes.has(code) ? code : undefined };
}
