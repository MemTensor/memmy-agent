import { AsyncLocalStorage } from "node:async_hooks";

export const INTERACTIVE_RETRIEVAL_TIMEOUT_MS = 8_000;
export const RETRIEVAL_BUDGET_HEADER = "x-memmy-retrieval-budget-ms";

export class RetrievalDeadlineError extends DOMException {
  constructor() {
    super("Memory retrieval deadline exceeded", "TimeoutError");
  }
}

type ModelRequestContext = { signal: AbortSignal; deadline?: { at: number; expire: () => void } };
const requests = new AsyncLocalStorage<ModelRequestContext | undefined>();

/** Both retrieval and direct inference are owned by a caller that can disconnect. */
export function modelRequestSignal(): AbortSignal | undefined {
  const request = requests.getStore();
  // Check the clock even if the deadline timer has not had a turn to run yet.
  if (request?.deadline && performance.now() >= request.deadline.at) request.deadline.expire();
  return request?.signal;
}

/** Only retrieval uses the reserved capacity and the shared deadline. */
export function interactiveModelSignal(): AbortSignal | undefined {
  return requests.getStore()?.deadline ? modelRequestSignal() : undefined;
}

export function withModelRequestSignal<T>(signal: AbortSignal, run: () => T): T {
  return requests.run({ signal }, run);
}

export function withoutInteractiveModelRequest<T>(run: () => T): T {
  return requests.run(undefined, run);
}

export async function withInteractiveModelRequest<T>(
  run: () => Promise<T>,
  options: { signal?: AbortSignal; timeoutMs?: number } = {}
): Promise<T> {
  if (requests.getStore()?.deadline) {
    interactiveModelSignal()?.throwIfAborted();
    return run();
  }
  return runWithDeadline(run, Math.min(options.timeoutMs ?? INTERACTIVE_RETRIEVAL_TIMEOUT_MS,
    INTERACTIVE_RETRIEVAL_TIMEOUT_MS), options.signal);
}

/** Preserve the existing per-stage fallback deadline within the caller's budget. */
export function withInteractiveModelTimeout<T>(run: () => Promise<T>, timeoutMs: number): Promise<T> {
  const parent = requests.getStore();
  if (!parent?.deadline) return run();
  return runWithDeadline(async () => {
    const signal = interactiveModelSignal()!;
    let onAbort!: () => void;
    const canceled = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      // An in-process inference can finish later. Its model permit is owned
      // by the in-flight task until that task actually settles.
      return await Promise.race([run(), canceled]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }, Math.min(timeoutMs, parent.deadline.at - performance.now()), parent.signal);
}

async function runWithDeadline<T>(run: () => Promise<T>, timeoutMs: number, parent?: AbortSignal): Promise<T> {
  const controller = new AbortController();
  const deadlineAt = performance.now() + timeoutMs;
  const expire = () => controller.abort(new RetrievalDeadlineError());
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  const timer = setTimeout(expire, Math.max(0, timeoutMs));
  try {
    return await requests.run({ signal, deadline: { at: deadlineAt, expire } }, async () => {
      interactiveModelSignal()?.throwIfAborted();
      const result = await run();
      interactiveModelSignal()?.throwIfAborted();
      return result;
    });
  } finally {
    clearTimeout(timer);
    // A failed or completed recall no longer owns any outstanding model work.
    controller.abort();
  }
}
