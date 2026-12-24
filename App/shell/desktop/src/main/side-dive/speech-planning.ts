import { isDeepStrictEqual } from "node:util";
import { transcriptOnlyDraft } from "./live-input.js";
import { commandSummary } from "./feedback.js";
import { hasInputBoundary, inputStatus } from "./input-boundary.js";
import type { Planner, Request } from "./model-protocol.js";
import type { ExecutionEvidence } from "./execution-ledger.js";
import type { SessionContext } from "./session-context.js";
import type { SpeechDraft, SpeechHypothesis } from "./speech-frames.js";
import type { Step, View } from "./contract.js";

type State = {
  serial: number;
  draft: SpeechHypothesis;
  request: Request;
  stop: AbortController;
  steps: Step[];
  operations: Step["op"][];
  complete: boolean;
  withdraw(): void;
};
type SpokenContext = Pick<Request, "preferences" | "conversation" | "taskState" | "en" | "guideOnly">;
export type SpeechReview = (view: View | undefined, preferences: Request["preferences"]) =>
  Pick<Request, "reviewedSpeech" | "speechTransfer"> | undefined;

// The microphone or recognizer owns the exact final text. A preliminary
// model response may contribute a plan, never a user message or an input.
// Neither audio bytes nor an AX handle enter this producer.
export class SpeechPlanning {
  private active?: State;
  private serial = 0;
  constructor(private readonly context: SessionContext, private readonly plan: Planner | undefined,
              private readonly history: () => readonly ExecutionEvidence[],
              private readonly timing?: import("./planning-metrics.js").PanelTiming) {}

  // An utterance can outlive a previous input. Only operation kinds
  // survive the handover from the unbound transcript to a new view.
  private takeText(draft?: SpeechHypothesis) {
    const state = this.active;
    if (!state || !draft || state.draft !== draft || !state.complete || !draft.current() ||
        draft.signal.aborted || state.request.view || !state.request.sessionContext ||
        !draft.window || !this.context.textCurrent(state.request)) return;
    this.detach(state);
    return {
      summary: { textOnly: true as const, version: state.request.sessionContext.version,
        steps: state.operations.map(op => ({ op })) },
      matches: (view: View, preferences: Request["preferences"]) => !!view.image && !!view.videoPicture &&
        view.app === draft.app && view.pid === draft.pid && view.window === draft.window &&
        isDeepStrictEqual(preferences, state.request.preferences),
    };
  }

  offer(draft: SpeechDraft | SpeechHypothesis, source: SpokenContext, preview: (step?: Step) => void = () => {}) {
    const prior = "picture" in draft ? draft.previousText : undefined;
    const inherited = prior && prior.utterance === draft.utterance && prior.instruction === draft.instruction &&
      prior.version < draft.version ? this.takeText(prior) : undefined;
    this.clear();
    if (!this.plan || !draft.current() || draft.signal.aborted || !draft.instruction.trim()) return;
    const textOnly = transcriptOnlyDraft(source.preferences);
    let view: View | undefined;
    if ("picture" in draft) {
      if (textOnly) return;
      const p = draft.picture;
      if (!p.pictureSize || !p.image || !draft.app) return;
      const [width, height] = p.pictureSize;
      view = {
        app: draft.app, pid: p.pid, window: p.window, observation: "", text: "", elements: {},
        rect: [0, 0, width, height], imageSize: [width, height], pictureSize: [width, height],
        image: p.image, videoPicture: true,
      };
    }
    this.context.partial(draft.instruction);
    const reviewedSpeech = view && inherited?.matches(view, source.preferences) ? inherited.summary : undefined;
    const request = this.context.bind({
      ...source, ...(reviewedSpeech ? { reviewedSpeech } : {}), submissionID: draft.utterance, partialSpeech: true,
      instruction: draft.instruction, fromVoice: true, previousActions: textOnly ? undefined : this.history(),
      pixels: !!view, freshVisual: true, view,
      ...("picture" in draft ? { captureTime: draft.picture.captureTime } :
        this.context.pendingInput ? { previousInputPending: true } : {}),
    }, draft.version);
    if (!request) { this.context.partial(""); return; }
    const stop = new AbortController();
    const state: State = {
      serial: ++this.serial, draft, request, stop, steps: [], operations: [], complete: false,
      withdraw: () => { if (this.active === state) this.clear(); },
    };
    this.active = state;
    this.timing?.({ kind: "draft_start", draft: state.serial });
    draft.signal.addEventListener("abort", state.withdraw, { once: true });
    const valid = () => !stop.signal.aborted && this.active === state && !draft.signal.aborted &&
      draft.current() && this.context.current(request);
    const infer = async () => {
      try {
        for await (const packet of this.plan!(request, stop.signal, state.withdraw)) {
          if (!valid()) return;
          if (packet.cancelled || packet.plan || packet.typing || packet.hangup) return;
          const proposal = packet.speechProposal;
          if (!proposal) continue;
          if (state.operations.length + state.steps.length + proposal.steps.length > 32) return;
          if (!request.view) {
            // A text-only hypothesis has no surface. Retain operation names
            // only, never its guessed controls, text, coordinates or keys.
            for (const step of proposal.steps) state.operations.push(step.op);
            continue;
          }
          // The picture has no corresponding native tree or control ID.
          if (proposal.steps.some(s => "index" in s && s.index != null)) return;
          state.steps.push(...proposal.steps);
        }
        if (!valid() || (!state.steps.length && !state.operations.length)) return;
        state.complete = true;
        this.timing?.({ kind: "draft_ready", draft: state.serial });
        const first = state.steps[0];
        if (first?.op === "point" && first.x != null && first.y != null) preview(first);
      } catch { /* A failed draft does not fail the confirmed request. */ }
      finally { if (!state.complete) state.withdraw(); }
    };
    stop.signal.addEventListener("abort", () => preview(), { once: true });
    void infer();
  }

  // Never wait for tentative speech. A completed plan can be reviewed.
  // A capable transport can instead retain a read-only decoder, without
  // consuming its answer. Both paths require a new matching observation.
  claim(draft?: SpeechDraft | SpeechHypothesis, canTransfer = false): SpeechReview | undefined {
    if (draft && this.active?.draft === draft)
      this.timing?.({ kind: "draft_claim", draft: this.active.serial });
    if (draft && !("picture" in draft)) {
      const inherited = this.takeText(draft);
      if (!inherited) { this.clear(); return; }
      let used = false;
      return (view, preferences) => {
        if (used) return;
        used = true;
        const frame = view?.frame;
        if (draft.signal.aborted || !draft.current() || !frame || frame.inspection || !view?.observation ||
            !hasInputBoundary(frame) || inputStatus(frame) !== "ready" ||
            frame.pid !== view.pid || frame.window !== view.window ||
            !inherited.matches(view, preferences)) return;
        return { reviewedSpeech: inherited.summary };
      };
    }
    const state = this.active;
    if (!state || !draft || state.draft !== draft || !draft.current() ||
        draft.signal.aborted || !state.request.sessionContext || !this.context.current(state.request)) {
      this.clear();
      return;
    }
    // A short utterance can be finalized before the first model token.
    // No guessed command is promoted. Allow a transport with acknowledged
    // turn updates to receive the actual user message on that one decoder.
    const transfer = !state.complete && !state.steps.length && canTransfer
      ? Object.freeze({ signal: AbortSignal.any([draft.signal, AbortSignal.timeout(1000)]) }) : undefined;
    if (!state.complete && (!transfer || !this.context.prepareTransfer(state.request, transfer))) {
      this.clear();
      return;
    }
    this.detach(state, transfer);
    const p = draft.picture;
    const version = state.request.sessionContext.version;
    const steps = state.steps.map(commandSummary);
    let used = false;
    return (view, preferences) => {
      if (used) return;
      used = true;
      const f = view?.frame;
      if (draft.signal.aborted || !draft.current() || !view?.videoPicture || !view.observation || !f ||
          view.app !== draft.app || view.pid !== p.pid || view.window !== p.window || f.inspection ||
          f.pid !== p.pid || f.window !== p.window || f.generation !== p.generation || f.revision !== p.revision ||
          !hasInputBoundary(f) || inputStatus(f) !== "ready" || f.inputRevision !== draft.inputRevision ||
          !f.captureTime || f.captureTime < p.captureTime || (f.retiredCaptureTime ?? 0) >= p.captureTime ||
          !isDeepStrictEqual(f.pictureSize, p.pictureSize) || view.image !== p.image ||
          !isDeepStrictEqual(preferences, state.request.preferences)) return;
      if (transfer) return !transfer.signal.aborted ? { speechTransfer: transfer } : undefined;
      return { reviewedSpeech: { version, steps } };
    };
  }

  private detach(state: State, speechTransfer?: Request["speechTransfer"]) {
    this.active = undefined;
    state.draft.signal.removeEventListener("abort", state.withdraw);
    state.stop.abort(speechTransfer ? { speechTransfer } : undefined);
  }
  clear() {
    if (!this.active) return;
    this.timing?.({ kind: "draft_retired", draft: this.active.serial });
    this.detach(this.active);
    this.context.partial("");
  }
}
