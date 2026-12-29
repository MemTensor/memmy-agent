import { AsyncLocalStorage } from "node:async_hooks";
import { interactiveRetrievalTimeoutMs } from "@memmy/agent-source-core/memory-connection";

export const RETRIEVAL_BUDGET_HEADER = "x-memmy-retrieval-budget-ms";

export class RetrievalDeadlineError extends DOMException {
  constructor() {
    super("Memory retrieval deadline exceeded", "TimeoutError");
  }
}

type RetrievalRequest = { signal: AbortSignal; deadlineAt: number; expire: () => void };
const requests = new AsyncLocalStorage<RetrievalRequest | "direct-inference" | undefined>();

function retrievalRequest(): RetrievalRequest | undefined {
  const request = requests.getStore();
  return request === "direct-inference" ? undefined : request;
}

export function isBackgroundModelRequest(): boolean {
  return requests.getStore() === undefined;
}

/** Direct inference skips background recovery and keeps its ordinary model budget. */
export function withDirectInference<T>(run: () => T): T {
  return requests.run("direct-inference", run);
}

export function interactiveModelSignal(): AbortSignal | undefined {
  const request = retrievalRequest();
  // Check the clock even if the deadline timer has not had a turn to run yet.
  if (request && performance.now() >= request.deadlineAt) request.expire();
  return request?.signal;
}

/** Bound wall-clock work limits by the monotonic request deadline without starting a new timer. */
export function interactiveWorkBudget(limitMs: number) {
  const signal = interactiveModelSignal();
  signal?.throwIfAborted();
  const request = retrievalRequest();
  const remaining = request ? request.deadlineAt - performance.now() : Infinity;
  return { signal, deadlineAt: Date.now() + Math.min(limitMs, remaining) };
}

export function withoutInteractiveModelRequest<T>(run: () => T): T {
  return requests.run(undefined, run);
}

export async function withInteractiveModelRequest<T>(
  run: () => Promise<T>,
  options: { signal?: AbortSignal; timeoutMs?: number } = {}
): Promise<T> {
  if (retrievalRequest()) {
    interactiveModelSignal()?.throwIfAborted();
    return run();
  }
  const ceiling = interactiveRetrievalTimeoutMs(process.env);
  return runWithDeadline(run, Math.min(options.timeoutMs ?? ceiling, ceiling), options.signal);
}

/** Cancelling speculative work must not expire its enclosing search or turn. */
export function withRetrievalTaskSignal<T>(signal: AbortSignal, run: () => T): T {
  const parent = retrievalRequest();
  return requests.run({
    signal: parent ? AbortSignal.any([parent.signal, signal]) : signal,
    deadlineAt: parent?.deadlineAt ?? Infinity,
    expire: parent?.expire ?? (() => {})
  }, run);
}

/** Preserve the existing per-stage fallback deadline within the caller's budget. */
export function withInteractiveModelTimeout<T>(run: () => Promise<T>, timeoutMs: number): Promise<T> {
  const parent = retrievalRequest();
  if (!parent) return run();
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
  }, Math.min(timeoutMs, parent.deadlineAt - performance.now()), parent.signal);
}

async function runWithDeadline<T>(run: () => Promise<T>, timeoutMs: number, parent?: AbortSignal): Promise<T> {
  const controller = new AbortController();
  const deadlineAt = performance.now() + timeoutMs;
  const expire = () => controller.abort(new RetrievalDeadlineError());
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  const timer = setTimeout(expire, Math.max(0, timeoutMs));
  try {
    return await requests.run({ signal, deadlineAt, expire }, async () => {
      interactiveModelSignal()?.throwIfAborted();
      try {
        const result = await run();
        interactiveModelSignal()?.throwIfAborted();
        return result;
      } catch (error) {
        // Some abortable APIs replace the reason with a generic AbortError.
        // Only recover it for actual cancellation, never for a failed operation.
        if (error instanceof Error && error.name === "AbortError") signal.throwIfAborted();
        throw error;
      }
    });
  } finally {
    clearTimeout(timer);
    // A failed or completed recall no longer owns any outstanding model work.
    controller.abort();
  }
}

// A queued request may have waited for model admission since it was prepared.
type SendGuard = (account: boolean, step?: string) => void;
const sendGuard = new AsyncLocalStorage<{ send: SendGuard; valid?: (step: string) => boolean }>();
export function withModelSendGuard<T>(send: SendGuard, run: () => T, valid?: (step: string) => boolean): T {
  return sendGuard.run({ send, valid }, run);
}
export function checkModelSend(account: boolean, step?: string) {
  sendGuard.getStore()?.send(account, step);
}
export function acceptsModelStep(step: string) {
  return sendGuard.getStore()?.valid?.(step) ?? true;
}
