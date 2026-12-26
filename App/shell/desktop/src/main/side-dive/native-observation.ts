import type { DesktopObservation } from "./desktop-vision.js";
import type { RecallEvent } from "./realtime-memory.js";

type Sample = {
  view: DesktopObservation;
  active: boolean;
  single: boolean;
  speaking: boolean;
  takeover: boolean;
  offered: boolean;
  authorized: boolean;
  disconnected: boolean;
  lastPoll: number;
  pendingWrites: ReadonlyMap<symbol, number>;
  pendingAudioBytes: number;
};

const waitStage = (ms: number) => ms >= 15_000 ? 3 : ms >= 10_000 ? 2 : ms >= 6000 ? 1 : 0;

// One per live peer. It receives snapshots and a diagnostic sink only.
// Neither a quiet model nor a quiet data channel establishes a transport failure.
export class NativeObservation {
  private business = performance.now();
  private control = this.business;
  private messages = 0;
  private businessStage = 0;
  private controlStage = 0;
  private writeStage = 0;
  private oldestWrite?: number;
  private revision?: number;
  private topology?: number;

  constructor(private log: (event: RecallEvent) => void) {}

  private gaps(now: number) {
    return { businessGapMs: Math.round(now - this.business), controlGapMs: Math.round(now - this.control),
      controlMessageCount: this.messages, action: "observe_only" };
  }

  progress(view?: DesktopObservation) {
    const now = performance.now();
    if (this.businessStage) this.log({ stage: "stall_cleared", elapsedMs: Math.round(now - this.business),
      metrics: { ...this.gaps(now), recoveredNaturally: 1 } });
    this.businessStage = this.messages = 0;
    this.business = now;
    this.revision = view?.boundary?.inputRevision;
    this.topology = view && (view.layout.topology ?? view.layout.generation);
  }

  received(now: number, count: number) {
    if (this.controlStage) this.log({ stage: "control_resumed", reason: "same_peer",
      elapsedMs: Math.round(now - this.control), metrics: { ...this.gaps(now), recoveredNaturally: 1 } });
    this.messages += count;
    this.control = now;
    this.controlStage = 0;
  }

  ended() {
    if (this.controlStage || this.businessStage || this.writeStage)
      this.log({ stage: "observation_ended", metrics: { ...this.gaps(performance.now()), recoveredNaturally: 0 } });
  }

  sample(state: Sample) {
    const now = performance.now();
    const business = state.active || state.pendingWrites.size ? waitStage(now - this.business) : 0;
    const control = now - this.control >= 60_000 ? 2 : now - this.control >= 30_000 ? 1 : 0;
    // Each send has an independent clock. Other activity cannot mask a stuck write.
    const oldest = state.pendingWrites.values().next().value;
    if (oldest !== this.oldestWrite) {
      this.oldestWrite = oldest;
      this.writeStage = 0;
    }
    const write = oldest == null ? 0 : waitStage(now - oldest);
    if (business <= this.businessStage && control <= this.controlStage && write <= this.writeStage) return;

    const edge = state.view.boundary;
    const changed = this.revision != null && edge?.inputRevision != null && this.revision !== edge.inputRevision;
    const { layout } = state.view;
    const blockedReason = state.pendingWrites.size ? "receipt_unknown" : state.offered ? "action_pending" :
      state.speaking ? "speaking" : state.takeover ? "takeover" :
      this.revision == null || edge?.inputRevision == null ? "unknown_boundary" :
      changed ? "physical_input" : edge.keysDown !== false || edge.buttonsDown !== false ? "input_held" :
      this.topology !== (layout.topology ?? layout.generation) ? "display_changed" :
      !state.active ? "no_task" : !state.single ? "ambiguous_task" : state.disconnected ? "disconnected" :
      state.pendingAudioBytes ? "pending_audio" : !state.authorized ? "not_authorized" :
      control < 2 ? "control_recent" : business < 3 ? "business_recent" : undefined;
    const metrics = { ...this.gaps(now), physicalInputChanged: Number(changed),
      speaking: Number(state.speaking), pendingWrites: state.pendingWrites.size,
      pendingAudioBytes: state.pendingAudioBytes, pollGapMs: Math.round(now - state.lastPoll),
      transportState: state.disconnected ? "disconnected" : "connected",
      wouldRecover: Number(!blockedReason), ...(blockedReason && { blockedReason }) };
    if (business > this.businessStage) {
      this.businessStage = business;
      this.log({ stage: ["", "stall_suspected", "stall_checked", "stall_observed"][business],
        elapsedMs: metrics.businessGapMs, metrics });
    }
    if (control > this.controlStage) {
      this.controlStage = control;
      this.log({ stage: control === 1 ? "control_silent" : "recovery_candidate", elapsedMs: metrics.controlGapMs, metrics });
    }
    if (write > this.writeStage) {
      this.writeStage = write;
      this.log({ stage: "receipt_pending", elapsedMs: Math.round(now - oldest!), metrics });
    }
  }
}
