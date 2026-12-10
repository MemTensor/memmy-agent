import type { DesktopMemoryStartupState, MemoryStartupPhase } from "@memmy/desktop-interface";

export class MemoryCredentialRejectedError extends Error {
  constructor() {
    super("Memory authentication rejected the configured credential");
  }
}

export class MemoryStartup {
  state: DesktopMemoryStartupState = this.initialState();
  private visible = false;
  private wake?: () => void;
  private reschedule?: () => void;
  private pending?: Promise<void>;
  private stopped = false;

  constructor(private notify?: (state: DesktopMemoryStartupState) => void) {}

  private initialState(): DesktopMemoryStartupState {
    return { status: "waiting", phase: "starting", confirmed: false, startedAt: Date.now() };
  }

  /** A restart requested during startup observes that same attempt, including its final result. */
  run(start: () => Promise<void>): Promise<void> {
    if (this.pending) {
      this.wake?.();
      return this.pending;
    }
    this.publish(this.initialState());
    this.pending = Promise.resolve().then(start).then(
      () => this.publish({ status: "ready" }),
      (error: unknown) => {
        this.publish({
          status: "failed",
          error: error instanceof Error ? error.message : String(error),
          ...(error instanceof MemoryCredentialRejectedError ? { code: "credential_rejected" } : {})
        });
        throw error;
      }
    ).finally(() => { this.pending = undefined; });
    return this.pending;
  }

  observe(phase?: MemoryStartupPhase, ownerStartedAt?: number): void {
    if (this.state.status !== "waiting") return;
    const startedAt = Math.min(this.state.startedAt, ownerStartedAt ?? this.state.startedAt);
    const next = { ...this.state, phase: phase ?? this.state.phase, confirmed: Boolean(phase), startedAt };
    if (next.phase !== this.state.phase || next.confirmed !== this.state.confirmed || startedAt !== this.state.startedAt) {
      this.publish(next);
    }
  }

  recheck(): void { this.wake?.(); }

  setVisible(visible: boolean): void {
    const changed = this.visible !== visible;
    this.visible = visible;
    if (visible) this.wake?.();
    else if (changed) this.reschedule?.();
  }

  close(): void {
    this.stopped = true;
    this.wake?.();
  }

  get closed(): boolean { return this.stopped; }

  throwIfClosed(): void {
    if (this.stopped) throw new Error("Desktop stopped observing Memory startup");
  }

  async nextCheck(): Promise<void> {
    this.throwIfClosed();
    const checkedAt = Date.now();
    const slow = this.state.status === "waiting" && checkedAt - this.state.startedAt >= 120_000;
    await new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout>;
      const finish = () => {
        clearTimeout(timer);
        this.wake = undefined;
        this.reschedule = undefined;
        resolve();
      };
      this.reschedule = () => {
        clearTimeout(timer);
        const interval = slow ? (this.visible ? 5_000 : 30_000) : 250;
        timer = setTimeout(finish, Math.max(0, checkedAt + interval - Date.now()));
      };
      this.wake = finish;
      this.reschedule();
    });
    this.throwIfClosed();
  }

  private publish(state: DesktopMemoryStartupState): void {
    this.state = state;
    if (this.stopped) return;
    try { this.notify?.(state); }
    catch (error) { console.warn("Could not deliver Memory startup status to the window", error); }
  }
}
