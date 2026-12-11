import { AsyncLocalStorage } from "node:async_hooks";

const HEARTBEAT_MS = 1_000;
export const MODEL_INTERRUPTION_GAP_MS = 5_000;
export const MODEL_BACKGROUND_RECOVERY_MS = 30_000;
export const MODEL_INTERRUPTION_CODE = "model_execution_interrupted";
export const MODEL_INTERRUPTION_MESSAGE_PREFIX = "Model request interrupted by a local execution pause (";

export class ModelExecutionInterruptedError extends Error {
  override readonly name = "ModelExecutionInterruptedError";
  readonly code = MODEL_INTERRUPTION_CODE;

  constructor(readonly interruptionMs: number) {
    super(`${MODEL_INTERRUPTION_MESSAGE_PREFIX}${Math.round(interruptionMs)}ms)`);
  }
}

const interactiveRequest = new AsyncLocalStorage<AbortSignal>();

/** Carry the existing caller deadline and disconnect signal into model calls. */
export function withInteractiveModelRequest<T>(signal: AbortSignal, run: () => T): T {
  return interactiveRequest.run(signal, run);
}

export function interactiveModelSignal(): AbortSignal | undefined {
  return interactiveRequest.getStore();
}

/** Observe model work and the recovery window with a shared process heartbeat. */
class ModelExecutionContinuity {
  private heartbeat?: ReturnType<typeof setInterval>;
  private lastTickAt = 0;
  private recoverySince?: number;
  private readonly listeners = new Set<(error: ModelExecutionInterruptedError) => void>();

  watch(onInterrupted: (error: ModelExecutionInterruptedError) => void) {
    let interrupted: ModelExecutionInterruptedError | undefined;
    const listener = (gap: ModelExecutionInterruptedError) => {
      if (interrupted) return;
      interrupted = new ModelExecutionInterruptedError(gap.interruptionMs);
      onInterrupted(interrupted);
    };
    this.observe();
    this.listeners.add(listener);
    this.startHeartbeat();
    return {
      interruption: () => {
        this.observe();
        return interrupted;
      },
      dispose: () => {
        this.listeners.delete(listener);
        this.stopIdleHeartbeat();
      }
    };
  }

  async waitForBackgroundAdmission(): Promise<void> {
    this.observe();
    while (this.recoverySince !== undefined) {
      await new Promise<void>(resolve => setTimeout(resolve, HEARTBEAT_MS));
      this.observe();
    }
  }

  private startHeartbeat(): void {
    if (this.heartbeat) return;
    this.lastTickAt = Date.now();
    this.heartbeat = setInterval(() => this.observe(), HEARTBEAT_MS);
    this.heartbeat.unref?.();
  }

  private stopIdleHeartbeat(): void {
    if (this.listeners.size > 0 || this.recoverySince !== undefined) return;
    clearInterval(this.heartbeat);
    this.heartbeat = undefined;
  }

  private observe(): void {
    if (!this.heartbeat) return;
    const now = Date.now();
    const gap = now - this.lastTickAt;
    this.lastTickAt = now;
    if (gap >= MODEL_INTERRUPTION_GAP_MS) {
      this.recoverySince = now;
      const error = new ModelExecutionInterruptedError(gap);
      for (const listener of this.listeners) listener(error);
    } else if (this.recoverySince !== undefined) {
      if (gap < 0) this.recoverySince = now;
      if (now - this.recoverySince >= MODEL_BACKGROUND_RECOVERY_MS) this.recoverySince = undefined;
    }
    this.stopIdleHeartbeat();
  }
}

export const modelExecutionContinuity = new ModelExecutionContinuity();
