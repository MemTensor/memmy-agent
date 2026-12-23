import type { Connect, LocalModel, LocalTurn, Planner, Request } from "./model-protocol.js";
import type { SessionVersion } from "./session-context.js";
import { hasInputBoundary, inputStatus } from "./input-boundary.js";
import { commandSummary } from "./feedback.js";
import { transferOutcome } from "./planning-metrics.js";
import { isInput } from "./contract.js";
import { isDeepStrictEqual } from "node:util";

export type InferenceTransfer = NonNullable<Request["speechTransfer"]>;

export type VisualRevision = Readonly<{
  scope: string;
  surface: string;
  after?: number;
  version: number;
  capture: number;
}>;

function visualRevision(r: Request, scope: string): VisualRevision | undefined {
  const v = r.view, f = v?.frame, c = r.sessionContext, live = r.liveVisual;
  if (!live?.surface || !v?.image || !v.videoPicture || !v.observation || !f || f.inspection || !c ||
      r.partialSpeech || r.pendingAction || r.speechID || r.later || r.pacing || r.clipboard ||
      r.omitFrameTime || !f.captureTime || f.captureTime !== c.frame || !hasInputBoundary(f) || inputStatus(f) !== "ready" ||
      f.generation !== live.generation || f.pid !== v.pid || f.window !== v.window) return;
  return {
    scope: JSON.stringify([scope, f.generation, f.inputRevision, c.actionCount, v.rect]),
    surface: live.surface, version: c.version, after: live.after, capture: f.captureTime,
  };
}

// These extensions are private to the trusted host. A model-authored event
// cannot select a transport, a submission, or a live update mode.
type Transport = {
  canUpdate(submissionID: string): boolean;
  stream(messages: unknown[], fast: boolean, signal: AbortSignal, turn?: LocalTurn,
         preview?: boolean, visual?: VisualRevision): ReturnType<LocalModel["stream"]>;
  cancelVisual?(): void;
  adoptPreparation?(source: LocalModel): boolean;
  adoptRevision?(source: LocalModel, ticket: InferenceTransfer, id: string, fast: boolean,
               visual?: VisualRevision, keepUnused?: boolean): boolean;
  unused?(): boolean;
  prepare(): Promise<void>;
  prepareCorrection?(): { finish(submission?: string): void } | undefined;
  warm?(): Promise<void>;
  close(): void;
};
type Options = {
  current(): boolean;
  voiceAllowed(): boolean;
  listening?(): boolean;
  connect: Connect;
  primary?: Transport;
  fork?(): Transport;
  // A provider can accept a new turn while idle without being able to
  // redirect a running decoder. Preserve its pending tool receipt.
  isolateActionPreviews?: boolean;
  planner(connect: Connect): Planner;
};

function scopeOf(r: Request) {
  const v = r.view, c = r.sessionContext;
  return JSON.stringify([
    c?.sessionID, c?.intent, r.submissionID, r.taskID,
    r.partialSpeech ? "draft" : c?.revision,
    v?.app, v?.pid, v?.window, v?.pictureSize ?? v?.frame?.pictureSize,
  ]);
}

type Handoff = { preparation?: boolean; transport: Transport; draft: Request; ticket: InferenceTransfer; dispose(): void };
type Branch = {
  scope?: string; transport: Transport; ready?: Promise<void>; idle?: NodeJS.Timeout; used?: boolean;
  speech?: boolean; expires?: number;
};
const spareLeaseMs = 15_000;
type Correction = {
  session: string; intent: number; action: number; utterance: string; expires: number;
  timer: NodeJS.Timeout; finish(submission?: string): void;
};
type Run = { controller: AbortController; scope: string; speech?: boolean };
type Main = Run & {
  drained: AbortController; visual?: VisualRevision; transfer?: Handoff; generation?: number;
  previousInputPending?: true; voice?: boolean; correction?: Correction;
  firstInputAt?: number;
};

function canConfirm({ draft, ticket, preparation }: Handoff, input: Request) {
  const previous = draft.sessionContext, c = input.sessionContext;
  const before = draft.view, view = input.view, f = view?.frame;
  const update = input.receiptTransfer?.refresh;
  const evidence = update?.latest ?? previous;
  if (ticket.signal.aborted || !previous?.frame || !evidence?.frame || !c || c.speech ||
      previous.sessionID !== c.sessionID || c.version <= evidence.version || c.plan !== evidence.plan + 1 ||
      previous.actionCount !== c.actionCount || c.actions.some(action => action.state === "pending") ||
      input.instruction.trim() !== draft.instruction.trim() || input.en !== draft.en ||
      input.guideOnly !== draft.guideOnly || !isDeepStrictEqual(input.preferences, draft.preferences) ||
      input.speechID || input.reviewedSpeech || input.previousInputPending || (input.freshVisual && !preparation) ||
      input.pacing || input.clipboard || input.later || input.omitFrameTime || !input.submissionID ||
      !before?.videoPicture || !before.image || !view?.videoPicture || !view.observation ||
      !f || f.inspection || !f.captureTime || c.frame !== f.captureTime || f.captureTime < previous.frame ||
      (f.retiredCaptureTime ?? 0) >= previous.frame || !hasInputBoundary(f) || inputStatus(f) !== "ready" ||
      view.app !== before.app || view.pid !== before.pid || f.pid !== view.pid ||
      view.window !== before.window || f.window !== view.window || view.image !== (update?.picture.image ?? before.image) ||
      !isDeepStrictEqual(view.pictureSize ?? f.pictureSize, before.pictureSize)) return false;
  if (update) {
    // Do not widen ordinary one-step handoffs. The planner certified the
    // newest coalesced frame against this exact receipt. Check the source
    // decoder, input, accounting and receiver again before steering it.
    const p = update.picture;
    if (draft.partialSpeech || update.from !== previous || evidence.sessionID !== previous.sessionID ||
        evidence.intent !== previous.intent || evidence.revision !== previous.revision || evidence.speech ||
        evidence.actionCount !== previous.actionCount || !isDeepStrictEqual(evidence.actions, previous.actions) ||
        evidence.version <= previous.version || evidence.plan <= previous.plan || evidence.frame <= previous.frame ||
        p.captureTime !== evidence.frame || f.captureTime <= p.captureTime || p.pid !== f.pid || p.window !== f.window ||
        p.generation !== f.generation || p.revision !== f.revision || !isDeepStrictEqual(p.pictureSize, before.pictureSize))
      return false;
  }
  if (draft.partialSpeech) {
    return ticket === input.speechTransfer && !input.receiptTransfer &&
      !!previous.speech && previous.intent + 1 === c.intent && !!input.fromVoice &&
      !input.typing && !input.recentCommands?.length && isDeepStrictEqual(c.actions, previous.actions);
  }
  const pending = previous.actions.at(-1), settled = c.actions.at(-1);
  const last = input.recentCommands?.at(-1), history = draft.recentCommands ?? [];
  return ticket === input.receiptTransfer && !input.speechTransfer &&
    !!draft.pendingAction && !previous.speech && draft.submissionID === input.submissionID &&
    draft.taskID === input.taskID && input.fromVoice === draft.fromVoice &&
    previous.intent === c.intent && previous.revision === c.revision && f.captureTime > previous.frame &&
    pending?.state === "pending" && pending.op === draft.pendingAction.command.op &&
    !!settled && settled.id === pending.id && settled.op === pending.op &&
    (settled.state === "sent" || settled.state === "confirmed") &&
    isDeepStrictEqual(previous.actions.slice(0, -1), c.actions.slice(0, -1)) &&
    !!last && last.app === view.app && last.window === view.window &&
    last.receipt === view.receipt && last.receipt.dispatch === "sent" &&
    input.recentCommands?.length === history.length + 1 &&
    history.every((item, i) => input.recentCommands?.[i] === item) &&
    isDeepStrictEqual(commandSummary(last.command), draft.pendingAction.command);
}

async function* read(
  transport: Transport, valid: () => boolean, messages: unknown[], fast: boolean, signal: AbortSignal,
  turn: LocalTurn | undefined, preview: boolean, visual?: VisualRevision,
) {
  for await (const item of transport.stream(messages, fast, signal, turn, preview, visual)) {
    if (signal.aborted || !valid()) return;
    yield item;
  }
}

function decisionOrder() {
  let latest: SessionVersion | undefined;
  return (r: Request) => {
    const c = r.sessionContext;
    // SessionContext.reset() changes its ID and resets only its plan count.
    // The evidence version remains monotonic for this host's whole lifetime.
    if (c && latest && (c.version <= latest.version ||
        (c.sessionID === latest.sessionID && c.plan <= latest.plan))) return false;
    if (c) latest = c;
    return true;
  };
}

// Production has one owner for all three transports. No provisional decoder,
// spare voice branch or speculative tool result is created here. A retained
// transport can still accept a revision to the picture of the same task.
export function createSerialInference(o: Pick<Options, "current" | "primary" | "connect" | "planner">) {
  const admit = decisionOrder();
  const { primary } = o;
  let active: {
    controller: AbortController; signal: AbortSignal; scope: string;
    generation?: number; visual?: VisualRevision; submissionID?: string;
  } | undefined;
  let previous: { scope: string; generation?: number } | undefined;
  let reset = false;
  // Keep this adapter's identity stable so receipt cursors survive normal
  // continuations. Scope changes discard only the provider's implicit view.
  const adapter: LocalModel = {
    async *stream(messages, fast, signal, turn) {
      const owner = active;
      if (!owner || !primary || signal.aborted || (turn && turn.submissionID !== owner.submissionID)) return;
      const valid = () => active === owner && !owner.signal.aborted && o.current();
      if (!valid()) return;
      const fresh = !turn?.speechID && (reset || (previous && (previous.scope !== owner.scope ||
        previous.generation !== owner.generation)));
      const input = fresh && turn ? { ...turn, freshVisual: true as const, continuation: undefined,
        allowAssistantText: undefined } : turn;
      previous = { scope: owner.scope, generation: owner.generation };
      reset = false;
      const visual = owner.visual;
      owner.visual = undefined;
      yield* read(primary, valid, messages, fast, signal, input, false, visual);
    },
  };
  const decode = o.planner(primary ? async () => {
    const owner = active;
    if (!owner || owner.signal.aborted || !o.current()) return;
    const model = await o.connect();
    if (active !== owner || owner.signal.aborted || !o.current()) return;
    return model === primary ? adapter : model;
  } : o.connect);
  const plan: Planner = async function* (request, signal, withdraw) {
    if (signal.aborted || !o.current() || request.pendingAction || request.previousInputPending ||
        request.partialSpeech || !admit(request)) return;
    active?.controller.abort();
    const controller = new AbortController();
    const joined = AbortSignal.any([signal, controller.signal]);
    const scope = scopeOf(request);
    const owner = { controller, signal: joined, scope, submissionID: request.submissionID,
      generation: request.view?.frame?.generation, visual: visualRevision(request, scope) };
    active = owner;
    const valid = () => active === owner && !joined.aborted && o.current();
    try {
      for await (const item of decode(request, joined, ids => { if (valid()) withdraw?.(ids); })) {
        if (!valid()) return;
        yield item;
      }
    } finally {
      if (active === owner) active = undefined;
    }
  };
  function retire() {
    const owner = active;
    active = undefined;
    owner?.controller.abort();
    primary?.cancelVisual?.();
    reset ||= !!previous;
    previous = undefined;
  }
  return { plan, retire };
}

// Cancellation or a completed primary wakes the waiter immediately.
async function available(ready: Promise<void> | undefined, signal: AbortSignal) {
  let wake!: () => void;
  const change = new Promise<void>(resolve => { wake = resolve; });
  signal.addEventListener("abort", wake, { once: true });
  try {
    if (!signal.aborted) await (ready ? Promise.race([ready, change]) : change);
  } finally { signal.removeEventListener("abort", wake); }
}

// The session owns admission and the device receipt. This channel owns only
// inference. A completed tool call can receive a live observation immediately,
// without waiting for its proposed action to settle. A busy decoder or live
// microphone stays isolated; at most one extra task-local branch is retained.
export function createTaskInference(o: Options) {
  let main: Main | undefined, update: Run | undefined;
  let branch: Branch | undefined;
  let held: Handoff | undefined;
  let primaryScope: string | undefined;
  let generation: number | undefined;
  let preparedFor: string | undefined;
  let correction: Correction | undefined;
  const admit = decisionOrder();
  let reset = false;
  // Scope changes discard the provider's implicit conversation. Do not set
  // freshVisual on the caller's Request: that would also remove separate,
  // explicitly authorized evidence for e.g. a cross-window transfer.
  const primary = o.primary;
  const listening = () => !!o.listening?.() && o.current() && o.voiceAllowed();
  // Only the unbound, never-used spare belongs to the listening panel.
  // Calls to retire() end the old task before the next utterance begins.
  const voiceSpare = () => !!branch && !branch.scope && !branch.used && !!branch.idle &&
    branch.expires != null && performance.now() < branch.expires &&
    !!branch.transport.unused?.() && listening();
  function finishCorrection(submission?: string) {
    const spare = correction;
    if (!spare) return;
    correction = undefined;
    clearTimeout(spare.timer);
    spare.finish(submission && listening() && performance.now() < spare.expires ? submission : undefined);
  }
  function prepareCorrection(r: Request, id: string) {
    const c = r.sessionContext, action = c?.actions.at(-1), expires = branch?.expires;
    if (correction && (!listening() || correction.utterance !== id ||
        correction.session !== c?.sessionID || correction.intent !== c.intent)) finishCorrection();
    // Only overlap a real correction while the prior device owner drains.
    // The interrupted primary has no history to transfer. Its replacement
    // shares the existing voice lease, never an extra background lifetime.
    if (correction || main || !r.partialSpeech || !r.previousInputPending || !c?.speech ||
        r.view || r.pixels || !action || action.state !== "uncertain" ||
        expires == null || !voiceSpare()) return;
    const empty = primary?.prepareCorrection?.();
    if (!empty) return;
    const timer = setTimeout(() => finishCorrection(), expires - performance.now());
    timer.unref();
    correction = { ...empty, timer, expires, session: c.sessionID, intent: c.intent, action: action.id, utterance: id };
  }
  const isolated: LocalModel = {
    async *stream(messages, fast, signal, turn) {
      const run = main;
      if (!primary || !run || signal.aborted || !o.current()) return;
      const fresh = !!turn && !turn.speechID &&
        (reset || (primaryScope != null && (primaryScope !== run.scope || generation !== run.generation)));
      primaryScope = run.scope;
      generation = run.generation;
      reset = false;
      const visual = run.visual;
      run.visual = undefined;
      if (correction && correction === run.correction)
        finishCorrection(!turn?.speechID && !turn?.later ? turn?.submissionID : undefined);
      const source = run.transfer;
      run.transfer = undefined;
      let transferred = false;
      if (source && held === source) {
        const { ticket } = source;
        if (!ticket.signal.aborted && (!source.draft.partialSpeech || o.voiceAllowed()) && turn &&
            !turn.speechID && !turn.later)
          transferred = source.preparation
            ? !!primary.adoptPreparation?.(source.transport)
            : !!primary.adoptRevision?.(source.transport, ticket, turn.submissionID, fast, visual,
              !!source.draft.partialSpeech && listening());
        if (!source.draft.partialSpeech)
          transferOutcome(ticket, source.preparation && transferred ? "preparation" : transferred);
        drop(transferred && !!source.draft.partialSpeech);
      }
      // A spoken submission can outlast its first observation. Leave at
      // most one empty verified thread ready for an immediate correction.
      // No timer-driven rewarming after it has expired or been consumed.
      if (primary.unused && run.voice && turn && preparedFor !== turn.submissionID && listening()) {
        preparedFor = turn.submissionID;
        if (!branch) void prepareSpeech().catch(() => {});
      }
      const input = turn && {
        ...turn, ...(run.previousInputPending ? { previousInputPending: true as const } : {}),
        ...(fresh ? { freshVisual: true as const, continuation: undefined, allowAssistantText: undefined } : {}),
      };
      yield* read(primary, () => main === run && o.current(), messages, fast, signal, input, false, visual);
    },
  };
  const normal = o.planner(primary ? async () => {
    const model = await o.connect();
    return model === primary ? isolated : model;
  } : o.connect);

  function release() {
    const old = branch;
    branch = undefined;
    clearTimeout(old?.idle);
    if (old && held?.transport === old.transport) drop();
    old?.transport.close();
  }
  function drop(keepUnused = false) {
    const previous = held;
    held = undefined;
    previous?.dispose();
    if (previous && previous.transport === branch?.transport) {
      if (keepUnused && listening() && branch.transport.unused?.()) {
        // adoptRevision swapped the verified empty primary into this
        // branch. Replace all metadata, including the previous owner.
        const spare: Branch = { transport: branch.transport };
        branch = spare;
        idle(spare);
      } else release();
    }
    else if (previous && primary === previous.transport) primary.cancelVisual?.();
  }
  function idle(extra: Branch) {
    if (held?.transport === extra.transport) return;
    if (!extra.scope && extra.idle && extra.expires != null) return;
    clearTimeout(extra.idle);
    if (!extra.scope) extra.expires = performance.now() + spareLeaseMs;
    extra.idle = setTimeout(() => { if (branch === extra) release(); }, spareLeaseMs);
    extra.idle.unref();
  }
  function hold(transport: Transport, ticket: InferenceTransfer, draft: Request) {
    // Only an unused handshake may transfer. It carries no proposals.
    const preparation = !!primary?.adoptPreparation && !primary.adoptRevision && !!o.isolateActionPreviews &&
      !!draft.pendingAction && !draft.partialSpeech && transport === branch?.transport && !branch.used;
    if (held || (!preparation && !primary?.adoptRevision) || (transport !== primary && transport !== branch?.transport) ||
        !(ticket?.signal instanceof AbortSignal) || ticket.signal.aborted ||
        !draft.view?.image || draft.previousInputPending || !o.current() ||
        (draft.partialSpeech && !o.voiceAllowed())) return;
    const revoke = () => { if (held?.ticket === ticket) drop(); };
    const timer = setTimeout(revoke, 1000);
    timer.unref();
    ticket.signal.addEventListener("abort", revoke, { once: true });
    held = { transport, draft, ticket, preparation, dispose() {
      clearTimeout(timer);
      ticket.signal.removeEventListener("abort", revoke);
    } };
  }
  function fork(scope?: string, submission?: string) {
    // Reserve no task metadata until the first actual inference. If the
    // final transcript overtakes a cold draft, the original handshake
    // and its original expiry remain available to the listening panel.
    if (scope && voiceSpare()) return branch!;
    if (branch?.expires != null && performance.now() >= branch.expires) release();
    if (branch && branch.scope != null && (branch.scope !== scope ||
        (branch.used && (!submission || !branch.transport.canUpdate(submission))))) release();
    if (!branch) {
      const transport = o.fork!();
      const fresh: Branch = { scope, transport };
      branch = fresh;
      // Only an empty handshake survives supersession. No image, text,
      // permission or utterance is captured by this promise.
      const start = !scope && transport.warm ? transport.warm() : transport.prepare();
      fresh.ready = start.then(() => { fresh.ready = undefined; }, error => {
        if (branch === fresh) release();
        throw error;
      });
      void fresh.ready.catch(() => {});
    }
    clearTimeout(branch.idle);
    branch.idle = undefined;
    branch.expires = undefined;
    branch.scope = scope;
    return branch;
  }
  // Called on a voice start/reopen, never just because the panel is open.
  // One unbound branch at most; the first real draft takes ownership of it.
  async function prepareSpeech() {
    if (!o.fork || !o.primary || !o.current() || !o.voiceAllowed() || update || branch?.scope) return;
    // A repeat onset does not renew the existing spare's 15-second lease.
    if (voiceSpare()) return branch?.ready;
    const spare = fork();
    idle(spare);
    await spare.ready;
    if (branch === spare && !spare.scope && (!o.current() || !o.voiceAllowed())) release();
  }
  function stopSpeech() {
    finishCorrection();
    preparedFor = undefined;
    if (update?.speech) update.controller.abort();
    if (branch && (!branch.scope || branch.speech)) release();
  }
  function retire() {
    finishCorrection();
    main?.controller.abort();
    update?.controller.abort();
    main = update = undefined;
    drop();
    if (!voiceSpare()) release();
    primary?.cancelVisual?.();
    reset ||= primaryScope != null;
    primaryScope = undefined;
    generation = undefined;
    preparedFor = undefined;
  }

  const plan: Planner = async function* (r, signal, withdraw) {
    if (signal.aborted || !o.current() || r.partialSpeech || r.pendingAction || !admit(r)) return;
    main?.controller.abort();
    update?.controller.abort();
    update = undefined;
    const scope = scopeOf(r);
    if (correction) {
      const c = r.sessionContext;
      if (!r.fromVoice || r.speechID || !listening() || c?.sessionID !== correction.session ||
          c.intent !== correction.intent + 1 || c.actions.at(-1)?.id !== correction.action)
        finishCorrection();
    }
    const transfer = held && (!held.draft.partialSpeech || o.voiceAllowed()) && canConfirm(held, r) ? held : undefined;
    if (!transfer) drop();
    if (branch && !voiceSpare() && transfer?.transport !== branch.transport &&
        (r.freshVisual || branch.scope !== scope || generation !== r.view?.frame?.generation || !branch.idle)) release();
    const run: Main = main = {
      controller: new AbortController(), drained: new AbortController(), scope, visual: visualRevision(r, scope),
      generation: r.view?.frame?.generation, transfer, correction,
      previousInputPending: r.previousInputPending, voice: r.fromVoice,
    };
    const active = AbortSignal.any([signal, run.controller.signal]);
    const valid = () => main === run && !active.aborted && o.current();
    try {
      for await (const item of normal(r, active,
          ids => { if (valid()) withdraw?.(ids); })) {
        if (!valid()) return;
        if (item.plan?.steps.some(isInput)) run.firstInputAt ??= performance.now();
        yield item;
      }
    } finally {
      if (main === run) main = undefined;
      run.drained.abort();
    }
  };

  const replan: Planner = async function* (r, signal, withdraw) {
    const id = r.submissionID, speech = r.partialSpeech === true;
    if (signal.aborted || !o.current() || !id || (!speech && !r.view?.image) || r.speechID ||
        speech === !!r.pendingAction || (speech && (!r.fromVoice || !o.voiceAllowed())) || !admit(r)) return;
    const scope = scopeOf(r);
    update?.controller.abort();
    drop();
    const run = update = { controller: new AbortController(), scope, speech };
    const active = AbortSignal.any([signal, run.controller.signal]);
    const valid = () => update === run && !active.aborted && o.current() && (!speech || o.voiceAllowed());
    let extra: Branch | undefined;
    let source: Transport | undefined;
    const park = () => {
      if (update !== run) return;
      if (source) hold(source, speech ? active.reason?.speechTransfer : active.reason?.receiptTransfer, r);
      else if (!speech && primary?.adoptPreparation && extra && branch === extra && !extra.used)
        hold(extra.transport, active.reason?.receiptTransfer, r);
    };
    if (primary?.adoptRevision || primary?.adoptPreparation)
      active.addEventListener("abort", park, { once: true });
    try {
      let connect: Connect = async () => {
        if (!valid()) return;
        const auth = await o.connect();
        return valid() ? auth : undefined;
      };
      if (o.primary) {
        prepareCorrection(r, id);
        // With turn-based realtime tools, starting a conditional plan on
        // the settled channel would consume its outstanding tool call.
        // A fast receipt would then cancel that plan, close the socket
        // and discard the very history the receipt belongs to.
        const independent = o.isolateActionPreviews && o.fork && !o.primary.adoptRevision;
        const canTransfer = () => !speech && !independent && scope === primaryScope && o.primary!.canUpdate(id);
        const first = main?.firstInputAt;
        // A streaming decoder can publish the first validated command
        // before the end of the response. Give only that first action
        // one display interval to drain, leaving an unused listening spare
        // unclaimed. Never wait for the device or for a new model output.
        if (!independent && !speech && first != null && main?.scope === scope && scope === primaryScope &&
            performance.now() - first < 35 && voiceSpare() && !canTransfer()) {
          const draining = AbortSignal.any([active, main.drained.signal, AbortSignal.timeout(16)]);
          await available(undefined, draining);
          if (!valid()) return;
        }
        if (!canTransfer()) {
          if (!o.fork) return;
          extra = fork(scope, id);
          if (extra.scope) extra.speech = speech;
          const draining = !speech && main?.scope === scope ? main.drained.signal : undefined;
          if (extra.ready && draining) {
            await available(extra.ready, AbortSignal.any([active, draining]));
            if (!valid() || branch !== extra) return;
          }
          if (extra.ready && !canTransfer()) await available(extra.ready, active);
          if (!valid() || branch !== extra) return;
          // The initial proposal often precedes turn/completed by only
          // a few ms. Move unsent work to that verified thread as soon
          // as it drains, even if the fallback is still starting.
          if (canTransfer()) {
            if (!voiceSpare()) release();
            extra = undefined;
          }
        }
        const transport = extra?.transport ?? o.primary;
        const live: LocalModel = {
          async *stream(messages, fast, owner, turn) {
            if (!valid() || owner.aborted || !turn || turn.submissionID !== id || turn.speechID || turn.later) return;
            if (extra) {
              if (branch !== extra || (extra.expires != null && !voiceSpare())) return;
              clearTimeout(extra.idle);
              extra.idle = undefined;
              extra.expires = undefined;
              extra.scope = scope;
              extra.speech = speech;
              extra.used = true;
            }
            source = transport;
            yield* read(transport, valid, messages, fast, owner, turn, true);
          },
        };
        connect = async () => valid() ? live : undefined;
      }
      // Only the parser is per observation. HTTP endpoints are stateless;
      // pass them the complete current context under the same cancel token.
      const infer = o.planner(connect);
      for await (const item of infer(r, active, ids => { if (valid()) withdraw?.(ids); })) {
        if (!valid()) return;
        if (speech && (item.plan || item.typing || item.hangup || item.cancelled)) return;
        yield item;
      }
    } finally {
      active.removeEventListener("abort", park);
      if (update === run) {
        update = undefined;
        if (extra && branch === extra) idle(extra);
      }
    }
  };

  return { plan, replan, retire, prepareSpeech, stopSpeech, canTransfer: !!primary?.adoptRevision };
}
