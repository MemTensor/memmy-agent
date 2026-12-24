import { isDeepStrictEqual } from "node:util";
import { commandSummary } from "./feedback.js";
import type { Withdraw } from "./app-events.js";
import { inspectionRequest, isInput, type Receipt, type Step } from "./contract.js";
import { actionId } from "./action-id.js";
import type { LivePicture } from "./live-observation.js";
import { type Planner, type Request, type StreamItem } from "./model-protocol.js";
import { canAdopt, inFlightRequest } from "./plan-evidence.js";
import type { SessionContext } from "./session-context.js";
import { receivedPlans } from "./received-plans.js";
import type { PreviewMetrics, TurnMetrics } from "./planning-metrics.js";

type Interrupt = (reason: "stop" | "review", packet: StreamItem) => void;
type Evidence = { base: Request; picture: LivePicture; request: Request; current(): boolean; stop(): void };
// Bound the time a newer observation can wait for a busy decoder. This
// deadline never delays a receipt, a handover or the normal planner.
const maxCoalescingMs = 1000;
type Revision = Evidence & {
  controller: AbortController;
  packets: StreamItem[];
  withdrawn: Set<string>;
  claimed?: boolean;
  metrics?: PreviewMetrics;
  // A newer in-flight frame was waiting when the device released.
  // It can qualify the connection for an update, never the old output.
  refresh?: Evidence;
  ready: boolean;
  failed: boolean;
  retired?: Withdraw;
  notify?(): void;
};

// One owner for the remaining command stream. The device owns a different
// lifetime. An observation can replace the entire unissued suffix while
// the prefix is still executing. No model callback can dispatch a command.
export class SessionPlanner {
  private sequence = 0;
  private replacement?: Revision;
  private latest?: Evidence;
  private deadline?: NodeJS.Timeout;
  private preempted = false;
  private receipt?: Receipt;
  private superseded = false;

  constructor(private readonly normal: Planner, private readonly replan: Planner | undefined,
              private readonly context: SessionContext, private readonly metrics?: TurnMetrics) {}

  get replacing() { return this.superseded; }

  private discard(reason: Parameters<PreviewMetrics["discard"]>[0] = "retired") {
    clearTimeout(this.deadline);
    this.deadline = undefined;
    const old = this.replacement;
    this.replacement = this.latest = undefined;
    old?.metrics?.discard(reason);
    old?.controller.abort();
  }

  retire() {
    this.discard();
    this.receipt = undefined;
    this.preempted = this.superseded = false;
  }

  observe(base: Request, step: Step, revision: number, picture: LivePicture,
          current: () => boolean, stop: () => void) {
    if (!this.replan || !current() || this.receipt) return;
    const active = this.replacement, previous = this.latest ?? active;
    if (previous && picture.captureTime <= previous.picture.captureTime) return;
    if (!previous && picture.image === base.view?.image) return;
    const evidence = inFlightRequest(base, picture, step, revision, ++this.sequence);
    const request = evidence && this.context.bind(evidence, revision);
    if (!request) {
      if (previous) this.discard("evidence");
      return;
    }
    this.superseded = true;
    const next = { base, request, picture, current, stop };
    if (active && !active.ready && !active.packets.some(packet => packet.plan)) {
      // One immediate preemption covers a slow first frame. During a burst,
      // binding the newest evidence already invalidates the running result.
      // Give that decoder a bounded chance to drain instead of repeatedly
      // cancelling its connection before even one command can arrive.
      if (this.preempted) {
        this.latest = next;
        if (!this.deadline) {
          this.deadline = setTimeout(() => this.advance(active), maxCoalescingMs);
          this.deadline.unref();
        }
        return;
      }
      this.preempted = true;
    }
    this.launch(next);
  }

  private advance(active: Revision) {
    const next = this.latest;
    if (!next || active !== this.replacement) return;
    if (this.receipt || !next.current() || !this.context.current(next.request)) this.discard("newer_frame");
    else this.launch(next);
  }

  private launch(input: Evidence) {
    this.discard("newer_frame");
    const version: Revision = { ...input, controller: new AbortController(), packets: [],
      withdrawn: new Set(), ready: false, failed: false };
    if (this.metrics) version.metrics = this.metrics.preview("planner");
    this.replacement = version;
    const { controller, packets, withdrawn } = version;
    const signal = controller.signal;
    const withdraw: Withdraw = ids => {
      if (signal.aborted || version.ready) return;
      for (const id of ids) withdrawn.add(id);
      for (let i = packets.length - 1; i >= 0; i--) {
        const item = packets[i];
        if ((item.commandID && ids.has(item.commandID)) || item.groupIDs?.some(id => ids.has(id)))
          packets.splice(i, 1);
      }
      version.retired?.(ids);
    };
    const run = async () => {
      try {
        for await (const item of this.replan!(input.request, signal, withdraw)) {
          if (signal.aborted) return;
          if (version.refresh) {
            // The displaced output may arrive between settlement and the
            // next verified view. It has no command or cancellation rights.
            version.metrics?.discard("newer_frame");
            version.failed = true;
            return;
          }
          if (this.latest && version === this.replacement) {
            // Start before iterator cleanup: even return() may never resolve.
            // Displaced output, including cancellation, has no authority.
            this.advance(version);
            return;
          }
          // The receipt is new evidence, not a new user instruction.
          // A matching revision may still finish after release. Adoption
          // will independently check the actual receipt and fresh screen.
          if (!version.claimed && !this.receipt && !this.context.current(input.request)) return;
          if (item.cancelled) {
            version.metrics?.discard("stop");
            if (version.claimed || (this.replacement === version && input.current())) input.stop();
            version.failed = true;
            return;
          }
          if (item.commandID && withdrawn.has(item.commandID)) continue;
          if (packets.length >= 1024 || withdrawn.size > 1024) {
            version.metrics?.discard("limit");
            version.failed = true;
            return;
          }
          if (item.plan) version.metrics?.plan(item.plan);
          packets.push(item);
          version.notify?.();
        }
      } catch {
        version.metrics?.discard("error");
        version.failed = true;
      } finally {
        version.ready = true;
        version.notify?.();
        this.advance(version);
      }
    };
    void run();
  }

  settled(receipt: Receipt) {
    this.receipt = receipt;
    // Never start inference on pending context after native completion.
    // A displaced decoder cannot substitute for the queued observation.
    const waiting = this.latest, active = this.replacement;
    if (!waiting) return;
    clearTimeout(this.deadline);
    this.deadline = undefined;
    this.latest = undefined;
    if (active && active.base === waiting.base && !active.ready && !active.failed &&
        !active.packets.length && !active.withdrawn.size && active.current() && waiting.current() &&
        waiting.picture.revision > active.picture.revision &&
        isDeepStrictEqual(active.request.pendingAction?.command, waiting.request.pendingAction?.command)) {
      active.refresh = waiting;
    } else this.discard("newer_frame");
  }

  // Exactly one successor may adopt the remaining plan. Frame equality
  // cannot replace an authorization, a real receipt or the ordinary input
  // checks. A provider that needs controls, effect confirmation or a final
  // answer must consult the settled context again.
  private claim(request: Request): Revision | undefined {
    const v = this.replacement;
    const action = request.recentCommands?.at(-1);
    // A fresh observation and the real receipt are newer than unfinished
    // inference on a pending command. Never queue that evidence behind a
    // decoder which has not produced any complete command.
    if (!v || !action || v.failed || !v.current() || !this.receipt ||
        !isDeepStrictEqual(v.request.pendingAction?.command, commandSummary(action.command)) ||
        (v.refresh && (v.ready || v.packets.length || v.withdrawn.size || !v.refresh.current())) ||
        !canAdopt(v.base, v.refresh?.picture ?? v.picture, this.receipt, request)) {
      v?.metrics?.discard(!action || !this.receipt || request.view?.receipt !== this.receipt ? "receipt" :
        request.view?.frame?.revision !== (v.refresh?.picture ?? v.picture).revision ? "newer_frame" :
        request.view?.image !== (v.refresh?.picture ?? v.picture).image ? "surface" :
        !isDeepStrictEqual(v.request.pendingAction?.command, commandSummary(action.command)) ? "command" : "evidence");
      this.retire();
      return;
    }
    v.claimed = true;
    this.replacement = undefined;
    this.retire();
    return v;
  }

  decisions(request: Request, signal: AbortSignal, interrupt: Interrupt, retired: Withdraw,
            eligible: boolean, adopted: () => void, fallback = this.normal,
            matched?: (picture: LivePicture) => void) {
    if (!eligible) {
      this.replacement?.metrics?.discard("ineligible");
      this.retire();
    }
    const version = this.claim(request);
    if (!version) return receivedPlans(fallback, request, signal, interrupt, retired);
    if (!version.packets.some(item => item.plan)) {
      // Confirmation may overtake the first proposed command. A provider
      // that supports correlated updates can take the actual receipt on
      // that same decoder. Never wait for or execute its old answer.
      const from = version.request.sessionContext;
      const latest = version.refresh?.request.sessionContext;
      const refresh = from && latest && version.refresh
        ? Object.freeze({ from, latest, picture: version.refresh.picture }) : undefined;
      const ticket = !version.ready && !signal.aborted && (!version.refresh || refresh)
        ? Object.freeze({ signal, ...(refresh ? { refresh } : {}) }) : undefined;
      if (!version.refresh) matched?.(version.picture);
      version.metrics?.discard(version.withdrawn.size ? "withdrawn" : version.ready ? "no_plan" : "pending");
      if (ticket) version.metrics?.transfer(ticket);
      version.controller.abort(ticket ? { receiptTransfer: ticket } : undefined);
      return receivedPlans(fallback, ticket ? { ...request, receiptTransfer: ticket } : request,
        signal, interrupt, retired);
    }
    const stream: Planner = async function* (input, active, withdraw) {
      const controller = version.controller;
      const abort = () => { controller.abort(); version.notify?.(); };
      active.addEventListener("abort", abort, { once: true });
      let published = false, tokens = 0;
      try {
        for (;;) {
          active.throwIfAborted();
          if (version.failed) break;
          const packet = version.packets.shift();
          if (!packet) {
            if (version.ready) break;
            await new Promise<void>(resolve => { version.notify = resolve; });
            version.notify = undefined;
            continue;
          }
          if (!packet.plan) {
            if (packet.tokens) tokens += packet.tokens;
            continue;
          }
          // An observation during input has no AX indices, no review and
          // no proof that the application committed an edit. Do not let a
          // historical result become an acknowledgement of this action.
          const last = input.recentCommands?.at(-1);
          const replay = (step: Step) => isInput(step) && !!last && !!input.view && !!version.base.view &&
            actionId(last.command, version.base.view) === actionId(step, input.view);
          // A request for evidence on this surface was issued BEFORE the
          // receipt. The executor already acquired that evidence. Present
          // it now rather than starting a second, future change interval.
          const needsEvidence = (step: Step) => step.op === "observe" && !step.app &&
            step.window == null && !step[inspectionRequest];
          if (packet.typing ||
              packet.plan.steps.some(step => needsEvidence(step) || replay(step) || ("index" in step && step.index != null) ||
                step.op === "done" || step.op === "task" || step.op === "cancelConfirmation")) {
            version.metrics?.discard(packet.typing ? "ineligible" :
              packet.plan.steps.some(needsEvidence) ? "needs_observation" :
              packet.plan.steps.some(step => "index" in step && step.index != null) ? "indexed" :
              packet.plan.steps.some(step => step.op === "done" || step.op === "task" ||
                step.op === "cancelConfirmation") ? "terminal" : "replay");
            break;
          }
          if (!published) {
            published = true;
            adopted();
            version.retired = withdraw;
            if (version.withdrawn.size) withdraw?.(version.withdrawn);
          }
          version.metrics?.eligible(packet.plan);
          yield packet;
        }
      } finally {
        if (!published) version.metrics?.discard("interrupted");
        active.removeEventListener("abort", abort);
        abort();
      }
      if (tokens) yield { tokens };
      // Never append a second planner to a partially published version.
      if (!published) yield* fallback(input, active, withdraw);
    };
    return receivedPlans(stream, request, signal, interrupt, retired);
  }
}
