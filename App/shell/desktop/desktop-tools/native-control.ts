import { randomUUID } from "node:crypto";
export function desktopNativeControlAvailable(): boolean {
  return (
    process.env.MEMMATE_DESKTOP_IPC === "1" &&
    process.connected === true &&
    typeof process.send === "function"
  );
}
export function requestDesktopNativeControl(
  operation: string,
  payload: Record<string, unknown> = {},
  signal?: AbortSignal | null,
): Promise<any> {
  if (!desktopNativeControlAvailable())
    return Promise.reject(new Error("Memmy native desktop transport is unavailable"));
  if (signal?.aborted) return Promise.reject(new Error("Native desktop turn has ended"));
  const requestId = randomUUID();
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error, value?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.removeListener("message", receive);
      signal?.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve(value);
    };
    const receive = (raw: unknown) => {
      if (!raw || typeof raw !== "object") return;
      const value = raw as Record<string, unknown>;
      if (value.type !== "memmate:native-control:result" || value.requestId !== requestId) return;
      if (typeof value.error === "string") finish(new Error(value.error));
      else finish(undefined, value.result);
    };
    const abort = () =>
      finish(new Error("Native desktop action cancelled; its result may be unknown and was not replayed"));
    const timer = setTimeout(
      () =>
        finish(new Error("Native desktop action timed out; its result may be unknown and was not replayed")),
      5 * 60_000,
    );
    timer.unref?.();
    process.on("message", receive);
    signal?.addEventListener("abort", abort, { once: true });
    try {
      process.send!({ type: "memmate:native-control:request", requestId, operation, ...payload }, (error) => {
        if (error) finish(error);
      });
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)));
    }
  });
}
