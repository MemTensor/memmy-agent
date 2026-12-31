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

/** Shared by requests, including their retry backoff. A pending recovery must
 * prove continuous execution; elapsed wall time across another sleep does not
 * satisfy it. Interactive callers retain their own cancellation/deadline. */
class ModelExecutionContinuity {
  private heartbeat?: ReturnType<typeof setInterval>;
  private users = 0;
  private lastTickAt = 0;
  private recoveryPending = false;
  private recoverySince = 0;
  private readonly listeners = new Set<(error: ModelExecutionInterruptedError) => void>();

  watch(onInterrupted: (error: ModelExecutionInterruptedError) => void): {
    interruption(): ModelExecutionInterruptedError | undefined;
    dispose(): void;
  } {
    const release = this.acquire();
    let interrupted: ModelExecutionInterruptedError | undefined;
    const listener = (gap: ModelExecutionInterruptedError) => {
      if (interrupted) return;
      // Each request attaches its own model context to the error.
      interrupted = new ModelExecutionInterruptedError(gap.interruptionMs);
      onInterrupted(interrupted);
    };
    this.listeners.add(listener);
    return {
      interruption: () => { this.observe(); return interrupted; },
      dispose: () => { this.listeners.delete(listener); release(); }
    };
  }

  async waitForBackgroundAdmission(): Promise<void> {
    const release = this.acquire();
    try {
      while (this.recoveryPending) {
        this.observe();
        if (Date.now() - this.recoverySince >= MODEL_BACKGROUND_RECOVERY_MS) {
          this.recoveryPending = false;
          break;
        }
        // This explicit background operation must also finish in a standalone
        // CLI with no other handles. Only the passive heartbeat is unref'ed.
        await new Promise<void>((resolve) => setTimeout(resolve, HEARTBEAT_MS));
      }
    } finally { release(); }
  }

  private acquire(): () => void {
    if (this.users++ === 0) {
      this.lastTickAt = Date.now();
      // No timer ran while idle. A prior interrupted request still requires a
      // fresh continuous recovery interval, however long wall time has passed.
      if (this.recoveryPending) this.recoverySince = this.lastTickAt;
      this.heartbeat = setInterval(() => this.observe(), HEARTBEAT_MS);
      this.heartbeat.unref?.();
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--this.users === 0) {
        clearInterval(this.heartbeat);
        this.heartbeat = undefined;
      }
    };
  }

  private observe(): void {
    const now = Date.now();
    const gap = now - this.lastTickAt;
    this.lastTickAt = now;
    if (gap < 0) {
      // A backward clock adjustment cannot prove an uninterrupted interval.
      if (this.recoveryPending) this.recoverySince = now;
      return;
    }
    if (gap < MODEL_INTERRUPTION_GAP_MS) return;
    this.recoveryPending = true;
    this.recoverySince = now;
    const error = new ModelExecutionInterruptedError(gap);
    for (const listener of this.listeners) listener(error);
  }
}

export const modelExecutionContinuity = new ModelExecutionContinuity();
