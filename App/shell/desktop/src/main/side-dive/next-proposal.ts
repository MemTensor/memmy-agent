import { planSchema, sameWindow, type Frame, type Plan, type Receipt, type Step, type View } from "./contract.js";
import type { ConcurrentNext } from "./concurrent-model.js";
import type { LivePicture } from "./live-observation.js";
import type { Planner, Request } from "./model-protocol.js";
import { hasInputBoundary, inputStatus } from "./input-boundary.js";
import { actionId } from "./action-id.js";
import type { PreviewMetrics, TurnMetrics } from "./planning-metrics.js";

// Preserve only the source of this exact, validated step. A later planner
// must not infer an old click's target from its own tree or pixel positions.
// This is receipt metadata only, never an input handle or permission.
type Source = { observation: string; title?: string; role?: string };
const sources = new WeakMap<View, WeakMap<Step, Source>>();
export function reviewedSource(view: View, step: Step) {
  const source = sources.get(view)?.get(step);
  if (source && source.observation === view.observation) return source;
}

// A parallel reader sees the goal and this window, not arbitrary editor
// contents, other windows, task dependencies or a custom instruction set.
// Keep those on the full planner. A typed or spoken goal uses the same path.
export function planningContext(request: Request): Step["op"][] | undefined {
  const v = request.view, f = v?.frame;
  if (!request.submissionID || !request.instruction || !v?.app || !v.observation || !v.videoPicture ||
      !v.image || !f?.captureTime || f.inspection || !f.pictureSize || !hasInputBoundary(f) ||
      inputStatus(f) !== "ready" || request.pacing || request.guideOnly || request.typing ||
      request.clipboard || request.earlier || request.later || request.previousWindows?.length ||
      request.preferences.instructions.trim() || v.liveSheet || v.liveEditor || v.unsafePasteSelection ||
      request.taskState?.some(t => t.id === request.taskID ? t.state !== "active" : t.state !== "done")) return;
  const done = request.recentCommands ?? [];
  if (done.some(entry => entry.app !== v.app || entry.window !== v.window ||
      (entry.source && entry.source.submissionID !== request.submissionID) ||
      entry.receipt.dispatch !== "sent" || entry.receipt.no_replay || entry.receipt.text_effect === "mismatch")) return;
  return done.map(entry => entry.command.op);
}

// A proposal has no authorization, native target or receipt when it arrives.
// Its owner is one specific action. Consume it at most once, at the very
// next planning boundary, after an independent post-action observation.
export type ProposalCheck = (instruction: string, step: Step, view: View) => boolean;

export class NextProposal {
  private candidate?: { step: ConcurrentNext; picture: LivePicture };
  private receipt?: Receipt;
  private offered?: () => void;
  private trace?: PreviewMetrics;
  constructor(private readonly source: Frame, readonly completed: Step["op"][], private readonly metrics?: TurnMetrics,
    private readonly check?: ProposalCheck) {}

  reviewing() {
    this.trace?.discard("newer_frame");
    this.trace = this.metrics?.preview("reader");
  }
  retired() { this.trace?.discard("retired"); }

  replace(step?: ConcurrentNext, picture?: LivePicture) {
    this.candidate = step && picture ? { step, picture } : undefined;
    if (this.candidate) this.trace?.plan({ steps: [this.candidate.step] });
    else this.trace?.discard("no_plan");
    if (this.candidate) this.offered?.();
  }

  delivered(receipt: Receipt) { this.receipt = receipt; }

  // A short action can return before its independent model finishes.
  // Never wait for it. Until the first main packet (including stop or
  // withdrawal), either source can supply the one proposal for this turn.
  compete(plan: Planner, eligible: () => boolean, accept: () => void): Planner {
    const self = this;
    return async function* (request, signal, withdraw) {
      const control = new AbortController();
      const active = AbortSignal.any([signal, control.signal]);
      let committed = false;
      const main = plan(request, active, ids => {
        if (!active.aborted) { committed = true; withdraw?.(ids); }
      })[Symbol.asyncIterator]();
      let offer!: (p: Plan | undefined) => void;
      const ready = new Promise<Plan | undefined>(resolve => { offer = resolve; });
      const abort = () => offer(undefined);
      const check = self.offered = () => {
        if (!committed && !active.aborted && eligible()) {
          const p = self.take(request);
          if (p) offer(p);
        }
      };
      signal.addEventListener("abort", abort, { once: true });
      let drained = false;
      try {
        signal.throwIfAborted();
        check();
        const first = main.next().then(packet => { committed = true; return packet; });
        const winner = await Promise.race([first, ready]);
        signal.throwIfAborted();
        if (winner && "steps" in winner && !committed && eligible()) {
          control.abort();
          accept();
          yield { plan: winner, tokens: 0 };
          return;
        }
        if (self.offered === check) self.offered = undefined;
        self.trace?.discard("competing_plan");
        let packet = await first;
        while (!packet.done) {
          signal.throwIfAborted();
          yield packet.value;
          packet = await main.next();
        }
        drained = true;
      } finally {
        if (self.offered === check) self.offered = undefined;
        signal.removeEventListener("abort", abort);
        if (!drained) {
          control.abort();
          // A transport that ignores cancellation must never hold up
          // the winner, nor is a late packet allowed into the queue.
          void main.return?.().catch(() => {});
        }
      }
    };
  }

  take(request: Request): Plan | undefined {
    const candidate = this.candidate;
    this.candidate = undefined;
    const v = request.view, f = v?.frame, last = request.recentCommands?.at(-1);
    const receipt = this.receipt;
    if (!candidate) return;
    if (!v || !f || !last || !receipt || receipt.dispatch !== "sent" ||
        receipt.no_replay || receipt.text_effect === "mismatch" || last.receipt !== receipt ||
        v.receipt !== receipt || request.recentCommands?.length !== this.completed.length + 1) {
      this.trace?.discard("receipt");
      return;
    }
    const { step, picture: p } = candidate;
    // Byte equality alone cannot bridge an A → B → A transition. Nor can
    // an old control tree be combined with a new picture of the same size.
    if (v.pid !== p.pid || v.window !== p.window || !sameWindow(this.source, f) ||
        this.source.generation !== p.generation || f.generation !== p.generation ||
        f.revision !== p.revision || f.inputRevision !== this.source.inputRevision ||
        !f.captureTime || f.captureTime <= p.captureTime || (f.retiredCaptureTime ?? 0) >= p.captureTime ||
        f.capturedAt == null || f.capturedAt <= p.capturedAt || !p.pictureSize ||
        p.pictureSize[0] !== f.pictureSize?.[0] || p.pictureSize[1] !== f.pictureSize[1] ||
        v.image !== p.image || !v.videoPicture || !v.observation || f.inspection) {
      this.trace?.discard(f.revision !== p.revision ? "newer_frame" : "surface");
      return;
    }
    const check = planSchema.safeParse({ steps: [step] });
    if (!check.success) { this.trace?.discard("proposal"); return; }
    if (step.op !== "done") {
      if (this.check?.(request.instruction, step, v) === false) { this.trace?.discard("ineligible"); return; }
      if (step.op === "scroll" && (!request.mousePosition || last.command.op === "scroll")) {
        this.trace?.discard("ineligible");
        return;
      }
      let control;
      if (step.op === "click") {
        // Only rebind a single enabled control in the NEW observation.
        // Ambiguous and pixel-only targets need the full planner again.
        const x = step.x * v.rect[2] / 1000, y = step.y * v.rect[3] / 1000;
        const hits = Object.entries(v.elements).filter(([id, [l, t, w, h]]) =>
          v.controls?.[id]?.press && x >= l && y >= t && x < l + w && y < t + h);
        if (hits.length !== 1 || v.controls?.[hits[0][0]]?.disabled) { this.trace?.discard("target"); return; }
        if (request.recentCommands?.some(item => item.command.op === "click" &&
            actionId(item.command, v) === actionId(step, v))) { this.trace?.discard("replay"); return; }
        control = v.controls?.[hits[0][0]];
      }
      const accepted = sources.get(v) ?? new WeakMap<Step, Source>();
      accepted.set(check.data.steps[0], { observation: v.observation, title: control?.title, role: control?.role });
      sources.set(v, accepted);
    }
    this.trace?.eligible(check.data);
    return check.data;
  }
}
