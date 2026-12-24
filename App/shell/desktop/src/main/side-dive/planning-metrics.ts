import { isInput, type Plan, type Receipt, type Step } from "./contract.js";

// Development-only, scoped to one live panel. No payload, app, task ID,
// account, wall clock, clipboard or native authorization enters an event.
type Reason = "newer_frame" | "surface" | "receipt" | "command" | "evidence" | "no_plan" | "pending" |
  "error" | "stop" | "limit" | "withdrawn" | "retired" | "ineligible" | "terminal" | "indexed" |
  "replay" | "needs_observation" | "proposal" | "target" | "competing_plan" | "disputed" | "interrupted";
type Event = "submit" | "reserve" | "input" | "receipt" | "during_frame" | "view" | "preview_start" |
  "preview_plan" | "preview_discard" | "preview_eligible" | "preview_yield" | "review_start" |
  "review_continue" | "review_stop" | "review_reobserve" | "review_used" | "review_missing" |
  "transfer_offer" | "preparation_reused" | "transfer_accepted" | "transfer_declined" | "formal_start" | "formal_result" |
  "formal_cancel" | "invalidate" | "end" | "speech_hint" | "speech_transfer_offer" | "local_decision";
type Origin = "planner" | "reader";
type Fields = {
  preview?: number;
  origin?: Origin;
  result?: "input" | "answer" | "other";
  dispatch?: "sent" | "not_sent" | "uncertain";
  reason?: Reason;
  elapsedMs?: number;
};
export type PlanningEvent = Readonly<{
  atMs: number; submission: number; action: number; kind: Event;
} & Fields>;
export type PlanningObserver = (event: PlanningEvent) => void;
const ms = (start: number) => Math.round((performance.now() - start) * 10) / 10;
function result(plan: Plan) {
  return plan.steps.some(isInput) ? "input" : plan.steps.some(s => s.op === "done") ? "answer" : "other";
}

export class PlanningSubscription {
  private serial = 0;
  private readonly start = performance.now();
  constructor(private observe?: PlanningObserver) {}
  close() { this.observe = undefined; }
  submit() {
    if (!this.observe) return;
    const submission = ++this.serial;
    return new TurnMetrics((action, kind, fields) => {
      if (!this.observe) return;
      try {
        this.observe(Object.freeze({ atMs: ms(this.start), submission, action, kind, ...fields }));
      } catch { /* A diagnostic consumer cannot interrupt a dispatch. */ }
    });
  }
}

// An offered receipt transfer can be rejected by the provider. Only the
// adapter's own return value may confirm that it adopted the decoder.
let offers: WeakMap<object, (accepted: boolean | "preparation") => void> | undefined;
export function transferOutcome(ticket: object, accepted: boolean | "preparation") {
  const finish = offers?.get(ticket);
  if (finish) { offers!.delete(ticket); finish(accepted); }
}

export class TurnMetrics {
  private action = 0;
  private serial = 0;
  private formalAt?: number;
  private issued?: Fields;
  private readonly proposed = new WeakMap<Plan, Fields>();
  private sources = new WeakMap<Step, Fields>();
  constructor(private report: (action: number, kind: Event, fields?: Fields) => void) {
    this.event("submit");
  }
  event(kind: Event, fields?: Fields) { this.report(this.action, kind, fields); }
  begin() {
    this.cancelFormal();
    this.sources = new WeakMap();
  }
  reserve() {
    this.action++;
    this.issued = undefined;
    this.event("reserve");
  }
  input(command?: Step) {
    this.issued = command && this.sources.get(command);
    this.event("input", this.issued);
  }
  receipt(receipt?: Receipt) {
    const dispatch = receipt?.dispatch;
    this.event("receipt", { ...this.issued,
      dispatch: dispatch === "sent" || dispatch === "not_sent" ? dispatch : "uncertain" });
    this.issued = undefined;
  }
  preview(origin: Origin) {
    const action = this.action, start = performance.now();
    const id = { preview: ++this.serial, origin };
    const emit = (kind: Event, fields?: Fields) => this.report(action, kind, { ...id, ...fields, elapsedMs: ms(start) });
    emit("preview_start");
    let completed = false;
    return {
      plan: (plan: Plan) => emit("preview_plan", { result: result(plan) }),
      eligible: (plan: Plan) => {
        completed = true;
        this.proposed.set(plan, id);
        emit("preview_eligible", { result: result(plan) });
      },
      discard: (reason: Reason) => {
        if (!completed) emit("preview_discard", { reason });
        completed = true;
      },
      transfer: (ticket: object) => {
        emit("transfer_offer");
        (offers ??= new WeakMap()).set(ticket, accepted =>
          emit(accepted === "preparation" ? "preparation_reused" : accepted ? "transfer_accepted" : "transfer_declined"));
      },
    };
  }
  formal() {
    this.cancelFormal();
    this.formalAt = performance.now();
    this.event("formal_start");
  }
  cancelFormal() {
    if (this.formalAt == null) return;
    this.event("formal_cancel", { elapsedMs: ms(this.formalAt) });
    this.formalAt = undefined;
  }
  packet(plan: Plan) {
    const origin = this.proposed.get(plan);
    if (origin) {
      this.cancelFormal();
      this.proposed.delete(plan);
      for (const step of plan.steps) if (isInput(step)) this.sources.set(step, origin);
      this.event("preview_yield", { ...origin, result: result(plan) });
    } else {
      for (const step of plan.steps) this.sources.delete(step);
      if (this.formalAt != null) {
        this.event("formal_result", { elapsedMs: ms(this.formalAt), result: result(plan) });
        this.formalAt = undefined;
      }
    }
  }
}

export type PreviewMetrics = ReturnType<TurnMetrics["preview"]>;

// A main-process developer can arm one panel before opening it. The only
// clock crossing process boundaries is monotonic. Never retain PCM, words,
// labels, screen content, input parameters, provider IDs or native handles.
type Mark = "panel_open" | "panel_close" | "speech_rise" | "speech_pause" | "partial" | "final" |
  "endpoint_held" | "repeat_requested" | "voice_stop" | "voice_submit" | "input_conflict" | "stop" | "resume";
type TimingData = PlanningEvent | { kind: Mark } |
  { kind: "voiced_packet"; buffered: boolean; durationMs: number } |
  { kind: "phase"; phase: import("./contract.js").Activity } |
  { kind: "draft_start" | "draft_ready" | "draft_claim" | "draft_retired"; draft: number };
type Entry = Readonly<TimingData & { monoNs: string }>;
type RecordTiming = (event: TimingData) => void;
let nextPanel: RecordTiming | undefined;

export function armPanelTiming() {
  if ((process.versions.electron && !process.defaultApp) || nextPanel) return;
  let closed = false, overflow = false;
  const events: Entry[] = [];
  const record: RecordTiming = event => {
    if (closed) return;
    if (events.length < 16384)
      events.push(Object.freeze({ ...event, monoNs: process.hrtime.bigint().toString() }));
    else overflow = true;
    if (event.kind === "panel_close") closed = true;
  };
  const dispose = () => {
    if (nextPanel === record) nextPanel = undefined;
    closed = true;
  };
  nextPanel = record;
  // A missed launch must not instrument some future panel.
  const timer = setTimeout(() => { if (nextPanel === record) dispose(); }, 30000);
  timer.unref();
  return { read: () => ({ events: events.slice(), overflow, closed }), dispose };
}

export function claimPanelTiming() {
  const record = nextPanel;
  nextPanel = undefined;
  if (!record || (process.versions.electron && !process.defaultApp)) return;
  record({ kind: "panel_open" });
  return record;
}
export type PanelTiming = NonNullable<ReturnType<typeof claimPanelTiming>>;
