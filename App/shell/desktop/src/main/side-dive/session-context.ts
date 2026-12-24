import { transcriptOnlyDraft } from "./live-input.js";
import { randomUUID } from "node:crypto";
import { isInput, type Receipt, type Step, type View } from "./contract.js";
import type { ExecutionEvidence, ExecutionLedger, ExecutionTicket } from "./execution-ledger.js";
import type { ConfirmedCommand } from "./feedback.js";
import type { Conversation, Request } from "./model-protocol.js";
import { followingInput, PlanScope } from "./plan-evidence.js";

// A read-only view of one instant. The local session ID is for diagnostics,
// never a credential. No native tickets, audio, pictures or text live here.
export type SessionVersion = Readonly<{
  sessionID: string;
  version: number;
  intent: number;
  revision: number;
  plan: number;
  speech?: number;
  frame?: number;
  actionCount: number;
  actions: readonly ExecutionEvidence[];
}>;

type Owner = { submissionID: string; instruction?: string; revision: number };
type SpeechBinding = { version: number; transfer?: Request["speechTransfer"]; textOnly?: { ticket?: ExecutionTicket; complete: boolean } };
type Draft = { text: string; version: number; submissionID?: string; revision?: number; bound?: SpeechBinding };
const historyLimit = 8; // Same window as ExecutionLedger.snapshot().

// One instance per panel. The ledger remains the only owner of executable
// tickets. Here an authorized input and its eventual receipt are events in
// the same order as speech, intent changes and planning observations.
export class SessionContext {
  private id = randomUUID();
  private version = 0;
  private intent = 0;
  private plan = 0;
  private closed = false;
  private scope = new PlanScope();
  private owner?: Owner;
  private draft?: Draft;
  private review?: SpeechBinding;
  private actionCount = 0;
  private readonly actions = new Map<ExecutionTicket, ExecutionEvidence>();
  private pending?: { ticket: ExecutionTicket; base?: SessionVersion };
  private delivered?: { ticket: ExecutionTicket; base: SessionVersion; receipt: WeakRef<Receipt> };
  private frame?: number;
  private sequence = -1;
  private readonly requests = new WeakMap<Request, SessionVersion>();

  constructor(private readonly ledger?: Pick<ExecutionLedger, "snapshot">) {}

  get contextID() { return this.id; }
  get pendingInput() { return !!this.pending; }

  private advance(newIntent = false) {
    this.scope.latest = undefined;
    this.delivered = undefined;
    if (newIntent) {
      this.scope = new PlanScope();
      this.frame = undefined;
      this.sequence = -1;
    }
    return ++this.version;
  }

  submit({ submissionID, instruction, revision }: Owner) {
    if (this.closed || !submissionID || !Number.isSafeInteger(revision) || revision < 0) return;
    if (this.owner?.submissionID === submissionID && revision < this.owner.revision) return;
    this.advance(true);
    this.intent++;
    this.owner = { submissionID, instruction, revision };
    this.review = this.draft && instruction?.trim() === this.draft.text.trim() ? this.draft.bound : undefined;
    this.draft = undefined;
  }

  retire(submissionID: string) {
    if (this.owner?.submissionID !== submissionID) return;
    const ticket = this.pending?.ticket;
    const action = ticket && this.actions.get(ticket);
    if (ticket && action?.state === "pending")
      this.actions.set(ticket, Object.freeze({ ...action, state: "uncertain" }));
    this.owner = undefined;
    this.review = undefined;
    this.advance(true);
  }

  partial(text: string) {
    if (this.closed) return;
    this.review = undefined;
    if (!text.trim()) {
      if (this.draft) this.advance(true);
      this.draft = undefined;
      return;
    }
    if (this.draft?.text !== text) this.draft = { text, version: this.advance(true) };
    return this.draft.version;
  }

  authorize(ticket: ExecutionTicket, submissionID: string, op: ExecutionEvidence["op"]) {
    if (this.closed || this.pending || this.actions.has(ticket) || !isInput({ op }) ||
        this.owner?.submissionID !== submissionID || this.draft) return;
    this.pending = { ticket, base: this.scope.latest };
    this.review = undefined;
    // The ledger can have gaps from reservations cancelled before dispatch.
    this.actionCount++;
    const id = this.ledger?.snapshot().at(-1)?.id ?? this.actionCount;
    this.actions.set(ticket, Object.freeze({ id, op, state: "pending" }));
    if (this.actions.size > historyLimit) {
      const oldest = this.actions.keys().next().value;
      if (oldest) this.actions.delete(oldest);
    }
    this.advance();
  }

  settle(ticket: ExecutionTicket, receipt?: Receipt) {
    const action = this.actions.get(ticket);
    if (ticket !== this.pending?.ticket || !action) return;
    const { base } = this.pending;
    this.pending = undefined;
    this.receiptChanged(ticket);
    const status = receipt?.dispatch;
    const state = status === "sent" || status === "not_sent" ? status : "uncertain";
    this.actions.set(ticket, Object.freeze({ ...action, state }));
    this.advance();
    if (receipt?.dispatch === "sent" && base && this.scope.owns(base) && base.plan === this.plan)
      this.delivered = { ticket, base, receipt: new WeakRef(receipt) };
  }

  confirm(ticket: ExecutionTicket) {
    const action = this.actions.get(ticket);
    if (action?.state !== "sent") return;
    this.receiptChanged(ticket);
    this.actions.set(ticket, Object.freeze({ ...action, state: "confirmed" }));
    const delivered = this.delivered;
    this.advance();
    if (delivered?.ticket === ticket) this.delivered = delivered;
  }

  private receiptChanged(ticket: ExecutionTicket) {
    // A device receipt invalidates every permission and picture. Only
    // this ticket's overlapping, entirely text-based advice can outlive it.
    if (this.draft && this.draft.bound?.textOnly?.ticket !== ticket) this.draft.bound = undefined;
    if (this.review?.textOnly?.ticket !== ticket) this.review = undefined;
  }

  // SpeechPlanning calls this only after receiving the full, clean stream.
  // It can validate a one-use transfer of operation names; it cannot make
  // current() succeed again or revive a decision, control ID or old frame.
  textCurrent(request: Request): boolean {
    const draft = this.draft, version = request.sessionContext, source = draft?.bound;
    if (this.closed || !version || this.requests.get(request) !== version || !draft || !source?.textOnly ||
        source.version !== version.version || draft.version !== version.speech ||
        request.submissionID !== draft.submissionID || request.instruction !== draft.text) return false;
    source.textOnly.complete = true;
    return true;
  }

  prepareTransfer(request: Request, transfer: NonNullable<Request["speechTransfer"]>) {
    const bound = this.draft?.bound;
    if (!bound || bound.transfer || bound.textOnly || transfer.signal.aborted || this.pending ||
        !this.current(request) || !request.fromVoice || !request.partialSpeech || !request.view?.image ||
        request.sessionContext?.version !== bound.version) return false;
    bound.transfer = transfer;
    return true;
  }

  private advice(request: Request, source?: SpeechBinding): Request["reviewedSpeech"] {
    const proposal = request.reviewedSpeech;
    if (!request.fromVoice || !source || !proposal || proposal.version !== source.version) return;
    if (!source.textOnly) return !proposal.textOnly && !request.partialSpeech ? proposal : undefined;
    const view = request.view;
    if (!source.textOnly.complete || !proposal.textOnly || !view?.videoPicture || !view.image ||
        request.omitFrameTime || !(request.captureTime ?? view.frame?.captureTime) ||
        (request.partialSpeech ? !!this.pending || !!request.previousInputPending : !view.observation) ||
        !proposal.steps.length || proposal.steps.length > 32) return;
    if (proposal.steps.some(({ op }) => !isInput({ op }) &&
        !["observe", "apps", "wait", "mark", "point", "clear"].includes(op))) return;
    const steps = Object.freeze(proposal.steps.map(({ op }) => Object.freeze({ op })));
    return Object.freeze({ version: source.version, textOnly: true, steps });
  }

  private snapshot(revision: number, frame?: number): SessionVersion {
    const snapshot = Object.freeze({
      sessionID: this.id, version: this.advance(), intent: this.intent, revision,
      plan: this.plan, ...(this.draft ? { speech: this.draft.version } : {}),
      ...(frame != null ? { frame } : {}), actionCount: this.actionCount,
      actions: Object.freeze([...this.actions.values()]),
    });
    this.scope.record(snapshot);
    return snapshot;
  }

  // A subsequent command in the same reply can have its own verified
  // observation and receipt without a second planning request. Advance
  // only the evidence version. Never resurrect a superseded model turn.
  rebase(base: Request, view: View, commands: readonly ConfirmedCommand[],
         conversation: readonly Conversation[], revision: number): Request | undefined {
    const delivery = this.delivered, version = base.sessionContext, receipt = delivery?.receipt.deref();
    if (!delivery || !version || !receipt || this.closed || this.draft || this.pending || !this.owner ||
        base.submissionID !== this.owner.submissionID || revision !== this.owner.revision ||
        version.revision !== revision || version !== delivery.base || this.requests.get(base) !== version ||
        !this.scope.owns(version) || version.plan !== this.plan || version.actionCount + 1 !== this.actionCount ||
        this.actions.get(delivery.ticket)?.op !== commands.at(-1)?.command.op) return;
    const next = followingInput(base, view, commands, conversation, receipt);
    if (!next) return;
    this.frame = next.captureTime;
    const bound = { ...next, sessionContext: this.snapshot(revision, this.frame) };
    this.requests.set(bound, bound.sessionContext);
    return Object.freeze(bound);
  }

  bind(request: Request, revision: number): Request | undefined {
    const { submissionID, instruction, partialSpeech, pendingAction } = request;
    if (this.closed || !submissionID || (!pendingAction && request.sessionContext) ||
        !Number.isSafeInteger(revision) || revision < 0) return;
    const frame = request.omitFrameTime ? undefined : request.captureTime ?? request.view?.frame?.captureTime;
    const owner = this.owner, draft = this.draft;
    if (partialSpeech) {
      if (!draft || pendingAction || instruction !== draft.text || submissionID === owner?.submissionID ||
          (draft.submissionID && draft.submissionID !== submissionID) || revision < (draft.revision ?? 0)) return;
    } else {
      if (draft || !owner || submissionID !== owner.submissionID || revision < owner.revision ||
          (owner.instruction != null && instruction !== owner.instruction)) return;
      if (pendingAction && (!this.pending?.base || request.sessionContext !== this.pending.base ||
          !this.scope.owns(this.pending.base) || pendingAction.revision !== revision ||
          revision !== owner.revision || !Number.isSafeInteger(pendingAction.sequence) ||
          pendingAction.sequence <= this.sequence || pendingAction.command.op !== this.actions.get(this.pending.ticket)?.op)) return;
    }
    if (frame != null && (!Number.isFinite(frame) ||
        (this.frame != null && frame < this.frame && (partialSpeech || revision === owner?.revision)))) return;
    if (draft) {
      draft.submissionID = submissionID;
      draft.revision = revision;
    }
    if (owner && !partialSpeech && revision !== owner.revision) {
      this.advance(true);
      this.review = undefined;
      owner.revision = revision;
    }
    if (frame != null) this.frame = frame;
    if (pendingAction) this.sequence = pendingAction.sequence;
    this.plan++;
    const sessionContext = this.snapshot(revision, frame);
    const bound = { ...request, sessionContext };
    const transfer = request.speechTransfer;
    if (!transfer || transfer !== this.review?.transfer || transfer.signal.aborted || draft || !request.fromVoice ||
        this.pending || request.previousInputPending || request.reviewedSpeech || request.speechID ||
        !request.view?.observation || !request.view.videoPicture || !request.view.image ||
        !frame) delete bound.speechTransfer;
    const advice = this.advice(request, draft?.bound ?? this.review);
    if (advice) bound.reviewedSpeech = advice;
    else delete bound.reviewedSpeech;
    if (draft) {
      const textOnly = (request.previousInputPending || transcriptOnlyDraft(request.preferences)) &&
        request.fromVoice && !request.view &&
        !request.speechID && !request.pixels && frame == null && !request.typing &&
        !request.clipboard && !request.earlier && !request.later && !request.liveHistory && !request.previousWindows;
      draft.bound = textOnly ? { version: sessionContext.version,
        textOnly: { ticket: this.pending?.ticket, complete: false } }
        : request.previousInputPending ? undefined : { version: sessionContext.version };
    }
    this.review = undefined;
    this.requests.set(bound, sessionContext);
    return Object.freeze(bound);
  }

  current(request: Request): boolean {
    return !this.closed && !!request.sessionContext && this.requests.get(request) === request.sessionContext &&
      this.scope.latest === request.sessionContext;
  }

  reset() {
    this.advance(true);
    this.id = randomUUID();
    this.owner = this.pending = this.draft = this.review = undefined;
    this.intent = this.plan = this.actionCount = 0;
    this.actions.clear();
  }

  close() {
    this.closed = true;
    this.reset();
  }
}
