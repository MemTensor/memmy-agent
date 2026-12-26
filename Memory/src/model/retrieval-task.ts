import { channel } from "node:diagnostics_channel";
import { setImmediate as yieldToIO } from "node:timers/promises";
import { interactiveModelSignal, withRetrievalTaskSignal } from "./request-scope.js";

const created = channel("undici:request:create");
const sent = channel("undici:request:bodySent");
// Bound the head start on a cold socket. Queued providers and in-process
// clients without an HTTP request never wait for this timer.
const DISPATCH_GRACE_MS = 50;

export function startRetrievalTask<T>(run: () => Promise<T>) {
  const controller = new AbortController();
  return withRetrievalTaskSignal(controller.signal, () => {
    const signal = interactiveModelSignal()!;
    signal.throwIfAborted();
    const started = performance.now();
    let admitted: number | undefined;
    let dispatched: number | undefined;
    let ready!: () => void;
    const dispatch = new Promise<void>(resolve => { ready = resolve; });
    // Socket callbacks can run outside the caller's async context on a pooled
    // connection. Correlate the transport objects, never URLs or model input.
    const requests = new WeakSet<object>();
    const onCreate = (event: unknown) => {
      if (interactiveModelSignal() !== signal) return;
      admitted ??= performance.now();
      const request = (event as { request?: object })?.request;
      if (request && typeof request === "object") requests.add(request);
    };
    const onSent = (event: unknown) => {
      if (!requests.has((event as { request: object })?.request)) return;
      dispatched ??= performance.now();
      ready();
    };
    created.subscribe(onCreate);
    sent.subscribe(onSent);
    let abort!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
    });
    // Observe rejection immediately, including a provider that ignores cancellation.
    const result = Promise.race([Promise.resolve().then(() => {
      signal.throwIfAborted();
      return run();
    }), cancelled]);
    const finish = () => {
      ready();
      signal.removeEventListener("abort", abort);
      created.unsubscribe(onCreate);
      sent.unsubscribe(onSent);
    };
    void result.then(finish, finish);
    return {
      started, result,
      cancel: () => controller.abort(),
      async waitForDispatch() {
        if (admitted === undefined) await yieldToIO();
        if (admitted === undefined || dispatched !== undefined) return;
        const timer = setTimeout(ready, DISPATCH_GRACE_MS);
        try { await dispatch; } finally { clearTimeout(timer); }
      },
      timing: () => ({
        requestCreatedMs: admitted === undefined ? undefined : admitted - started,
        dispatchMs: dispatched === undefined ? undefined : dispatched - started
      })
    };
  });
}
