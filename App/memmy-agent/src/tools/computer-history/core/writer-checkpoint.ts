import { randomUUID } from "node:crypto";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { persistedCheckpoint, type PersistedCheckpoint } from "./recorder-checkpoint.js";
import type { CaptureRange } from "./event-capture-source.js";

export interface RecorderFence {
  complete: boolean;
  rangeEvaluated: boolean;
  through: string;
  watermark?: PersistedCheckpoint["watermark"];
  issues?: string[];
}

export function checkpointWriter(child: ChildProcessWithoutNullStreams, range?: CaptureRange, through = range?.through ?? new Date().toISOString()): Promise<RecorderFence> {
  const id = randomUUID();
  return new Promise<RecorderFence>(resolve => {
    let buffered = "", done = false;
    const finish = (complete: boolean, rangeEvaluated = false, durable?: PersistedCheckpoint) => {
      if (done) return; done = true; clearTimeout(timer);
      child.stdout.off("data", onData); child.off("exit", failed); child.off("error", failed);
      resolve({ complete, rangeEvaluated, through, ...(durable ? { watermark: durable.watermark, issues: durable.issues } : {}) });
    };
    const failed = () => finish(false);
    const onData = (chunk: Buffer) => {
      buffered += chunk.toString("utf8");
      if (buffered.length > 32_768) buffered = buffered.slice(-16_384);
      let end: number;
      while ((end = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, end); buffered = buffered.slice(end + 1);
        if (!line.startsWith("[recorder-checkpoint] ")) continue;
        try {
          const result = JSON.parse(line.slice(22));
          if (result.id !== id) continue;
          if (result.watermark !== undefined) {
            const durable = persistedCheckpoint.parse(result);
            if (range && durable.through !== through) return failed();
            finish(durable.complete, durable.rangeEvaluated, durable);
          } else finish(result.complete === true, result.rangeEvaluated === true);
        } catch { /* Only the requested checkpoint is accepted. */ }
      }
    };
    const timer = setTimeout(failed, 12_000); timer.unref();
    child.stdout.on("data", onData); child.once("exit", failed); child.once("error", failed);
    if (!child.stdin.writable || child.exitCode !== null || child.signalCode !== null) return failed();
    child.stdin.write(`${JSON.stringify({ kind: "checkpoint", id, ...(range ? { ...range, through } : {}) })}\n`, error => { if (error) failed(); });
  });
}
