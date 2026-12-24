import type { Frame } from "./contract.js";
import type { FrameNotice } from "./watch.js";

export type WakeReason = "changed" | "timeout" | "retired";
type Listener = (notice?: FrameNotice) => void;

// Loading a view and delaying an action are different operations. Anchor
// this budget to the observation, so time spent in the model counts. A
// quiet display is an opportunity to observe, never proof of success.
export function waitForFeedback(
  source: Frame,
  sampled: Frame,
  timeout: number,
  signal: AbortSignal,
  subscribe: (listener: Listener) => () => void,
): Promise<WakeReason> {
  signal.throwIfAborted();
  const left = Math.ceil(timeout - (sampled.time - source.time) * 1000);
  if (left <= 0) return Promise.resolve("timeout");
  const quietMs = 120;
  return new Promise((resolve, reject) => {
    let revision = source.revision ?? 0;
    let quiet: NodeJS.Timeout | undefined;
    let closed = false;
    let off: (() => void) | undefined;
    const deadline = setTimeout(() => settle("timeout"), left);
    function settle(result?: WakeReason) {
      if (closed) return;
      closed = true;
      clearTimeout(deadline);
      clearTimeout(quiet);
      signal.removeEventListener("abort", cancel);
      off?.();
      if (result) resolve(result);
      else reject(signal.reason);
    }
    function cancel() { settle(); }
    function notice(n?: FrameNotice) {
      if (closed || !n || n.pid !== source.pid || n.window !== source.window ||
          (n.generation ?? -1) < (source.generation ?? -1)) return;
      if (n.invalidated || n.generation !== source.generation ||
          (source.captureTime != null && (n.retiredCaptureTime ?? 0) >= source.captureTime)) {
        settle("retired");
        return;
      }
      if (n.revision == null || n.revision <= revision || n.capturedAt == null ||
          n.capturedAt < source.time || (source.captureTime != null &&
          (n.captureTime == null || n.captureTime <= source.captureTime))) return;
      revision = n.revision;
      clearTimeout(quiet);
      const age = Math.max(0, sampled.time - n.capturedAt) * 1000;
      quiet = setTimeout(() => settle("changed"), Math.max(0, Math.ceil(quietMs - age)));
    }
    signal.addEventListener("abort", cancel, { once: true });
    // Register and read the most recent notice synchronously. An observation
    // may arrive while the sample reply is still coming through the pipe.
    off = subscribe(notice);
    if (closed) off();
    else notice(sampled);
  });
}
