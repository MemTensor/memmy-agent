import { randomUUID } from "node:crypto";
import type { VoiceDraft } from "../model-platform/qwen-live.js";
import { sideDiveDiagnostic, sideDiveErrorFields } from "./diagnostics.js";
import { commandGrid, displayConfirmation, mapDisplayInput, nativeStep, wheelDirection, type DisplayCommand, type NativeStep } from "./display-command.js";
import { nearPointer } from "./desktop-picture.js";
import type { DisplayPort, DisplayResult, ReceiverIdentity } from "./display-input.js";
import type { ChooseNavigation, Navigation } from "./voice-navigation.js";
import type { SpeechPicture } from "./speech-picture.js";
import type { LiveTurn } from "./live-session.js";
import type { Planner, Request } from "./model-protocol.js";

type Ports = {
  signal: AbortSignal;
  current(): boolean;
  display: DisplayPort;
  plan: Planner;
  choose: ChooseNavigation;
  look?(draft: VoiceDraft, intent: Extract<Navigation, { mode: "look" }>): void;
  approach?(draft: VoiceDraft, action: "drag" | "click"): ReturnType<SpeechPicture["approach"]>;
  candidate?(draft: VoiceDraft, action: "drag" | "click"): ReturnType<SpeechPicture["candidate"]>;
  context(): Pick<Request, "preferences" | "en" | "conversation">;
  acquire(id: string): { live: LiveTurn; retire(): void } | undefined;
};

// Only the optional sentence terminator is outside the tentative
// boundary. Keep all other punctuation, spaces and scripts verbatim.
export const gestureWords = (text: string) => text.replace(/[。.]$/u, "").trimEnd();

// A normalized comparison only keeps a read in flight. A dispatch still
// needs the exact current snapshot and the same speech owner.
const lineage = (text: string) => gestureWords(text).normalize("NFC");

// A new burst may already be on the wire while the previous text is
// still being displayed. Keep the frame and wait for the model to read
// the updated draft. This applies only to unspent provisional inputs.
const sameAudio = ({ onset }: VoiceDraft) => !onset || onset.at === onset.current();

// A provisional turn has no user history entry, command queue or independent
// result. The final utterance takes its receipts into the ordinary display
// journal. A new speech item can never inherit its coordinates.
export class SpeechLead {
  readonly trace = randomUUID();
  readonly steps: NativeStep[] = [];
  private latest?: VoiceDraft;
  private timer?: NodeJS.Timeout;
  private recheck?: NodeJS.Timeout;
  private work?: Promise<void>;
  private planning?: { text: string; controller: AbortController; locating?: boolean };
  private revisionChanged?: (value: VoiceDraft) => void;
  private sealed = false;
  private readonly reader = new AbortController();
  private stable = 0;
  private endpointTimer?: NodeJS.Timeout;
  private ended = false;
  private wake?: () => void;

  transcribed() { this.wake?.(); }

  // The speech endpoint retires partial navigation. Allow the last text
  // reader to finish for THIS utterance only. A final transcript may use
  // the picture while the provider is still deciding how to route it.
  endpoint() {
    this.ended = true;
    this.endpointTimer = setTimeout(() => this.seal(), 6000);
    this.endpointTimer.unref?.();
  }
  private admitted = false;
  private positioning = false;
  private changedAt = 0;
  private handled?: string;
  private lastSnapshot?: string;

  constructor(private readonly o: Ports) {}

  // A reader may prepare a classification while location and permission
  // checks run. This is not a receipt and consumes no words.
  get locating() {
    return this.planning?.locating === true && !this.planning.controller.signal.aborted && !this.sealed;
  }

  get consumed() {
    // Reaching the point consumes no words and completes no gesture.
    return !this.positioning && (this.admitted || this.steps.some(step => step.row.result !== "not_sent"));
  }

  update(value: VoiceDraft) {
    if (this.sealed || !this.o.current()) return;
    const text = gestureWords(value.text);
    const required = text.length;
    // Repeated snapshots do not move the debounce deadline. A decision to
    // defer applies only to that snapshot, never to the rest of the utterance.
    const stable = this.stable;
    this.stable = value.stable;
    this.wake?.();
    if (this.lastSnapshot === value.text && (this.work || value.stable <= stable ||
        value.stable < required || stable >= required)) return;
    if (this.lastSnapshot !== value.text) this.revision++;
    this.lastSnapshot = value.text;
    this.revisionChanged?.(value);
    this.latest = text ? value : undefined;
    this.changedAt = performance.now();
    const job = this.planning;
    clearTimeout(this.recheck);
    // The provider can rebuild the entire tail of one packet token by
    // token. Withdraw authority synchronously (valid below), but coalesce
    // cancellation of the in-flight read until that packet has settled.
    const next = lineage(value.text);
    // A provider can temporarily retract a suffix and then reconstruct it
    // one token at a time. Never grant on that shorter prefix. Keep an
    // unspent reservation while it is still a possible reconstruction,
    // even if a new token does not arrive within a debounce interval.
    if (job && !next.startsWith(job.text) && !job.text.startsWith(next) && !this.admitted) {
      this.recheck = setTimeout(() => {
        if (this.planning === job && !this.admitted) job.controller.abort();
      }, 35);
      this.recheck.unref?.();
    }
    // Collapse a burst of revised tokens and retain only its newest snapshot.
    this.schedule();
  }

  private schedule() {
    clearTimeout(this.timer);
    if (!this.latest || this.work || this.sealed || this.audioPending) return;
    const wait = Math.max(0, 85 - (performance.now() - this.changedAt));
    this.timer = setTimeout(() => {
      const draft = this.latest;
      if (!draft || this.sealed || !this.o.current()) return;
      this.latest = undefined;
      if (!sameAudio(draft)) return;
      const controller = new AbortController();
      this.planning = { text: lineage(draft.text), controller };
      this.work = this.run(draft, controller).catch(error => {
        sideDiveDiagnostic("voice.lead.ended", {
          interrupted: controller.signal.aborted, ...sideDiveErrorFields(error),
        }, this.trace);
      }).finally(() => {
        this.revisionChanged = undefined;
        controller.abort();
        this.work = this.planning = undefined;
        this.admitted = false;
        this.schedule();
      });
    }, wait);
    this.timer.unref?.();
  }

  seal() {
    this.sealed = true;
    clearTimeout(this.endpointTimer);
    this.reader.abort();
    this.latest = undefined;
    clearTimeout(this.timer);
    clearTimeout(this.recheck);
    // Once the OS has accepted the input, the same ticket must settle it.
    if (!this.admitted) this.planning?.controller.abort();
    return this.work;
  }

  private revision = 0;
  private audioPending = false;
  listen(draft: VoiceDraft, picture: SpeechPicture, active: () => boolean) {
    if (!draft.prefixAudio || this.sealed || draft.signal.aborted || draft.item !== picture.item) return;
    const signal = AbortSignal.any([this.o.signal, draft.signal, this.reader.signal, picture.lifetime]);
    const valid = () => !signal.aborted && !this.sealed && !this.ended && !this.admitted &&
      !this.handled && !this.steps.length && this.o.current() && active();
    void picture.listen(draft, () => this.revision).then(async position => {
      if (!position || !valid() || this.locating || this.positioning || !position.current()) return;
      // The normal reader and the acoustic reader share one navigation
      // ticket. Retire only a still-unspent interpretation. Never disturb
      // receiver checks or an input that may have crossed the OS boundary.
      this.audioPending = true;
      clearTimeout(this.timer);
      this.planning?.controller.abort();
      await this.work;
      if (!valid() || !position.current()) return;
      // After admission, an ASR endpoint must not discard the real
      // delivery receipt. Before admission valid() still checks every
      // speech, frame and ownership revocation at the last boundary.
      this.work = this.position(draft, position, position.action, this.o.signal, valid)
        .catch(error => {
          if (!signal.aborted) sideDiveDiagnostic("voice.contact.failure", sideDiveErrorFields(error), this.trace);
        })
        .finally(() => { this.work = undefined; });
      await this.work;
    }).catch(error => {
      if (!signal.aborted) sideDiveDiagnostic("voice.contact.failure", sideDiveErrorFields(error), this.trace);
    }).finally(() => {
      if (!this.audioPending) return;
      this.audioPending = false;
      this.admitted = false;
      this.schedule();
    });
  }

  private async position(draft: VoiceDraft, position: NonNullable<Awaited<ReturnType<SpeechPicture["approach"]>>>,
      action: "drag" | "click" | "move", signal: AbortSignal, valid: () => boolean, target?: string) {
    const { utterance } = draft.item;
    const { desktop, command } = position;
    const current = () => valid() && position.current();
    if (!current()) return;
    const mapped = mapDisplayInput(command, desktop);
    if (!mapped || "peek" in mapped) return;
    const { x, y, displayID } = mapped.input;
    const cursor = desktop.layout.cursorPosition;
    if (x == null || y == null || (cursor && desktop.layout.cursorDisplayID === displayID &&
        nearPointer(cursor, [x, y]))) return;
    // A move is a real native action with its own ticket and receipt.
    // The reader may be revoked until dispatch. Once admitted, wait
    // for its receipt before the ordinary turn can start.
    const lease = this.o.acquire(this.trace);
    if (!lease) return;
    this.positioning = true;
    let result: DisplayResult | undefined, receiver: ReceiverIdentity | undefined;
    try {
      const active = AbortSignal.any([lease.live.begin(), signal]);
      await lease.live.dispatch("move", async authorize => {
        result = await this.o.display.execute({ ...mapped, fromPreview: true }, desktop, active, this.trace, async target => {
          if (!target.unlaunched) {
            const { pid, app, launch, executable } = target;
            receiver = { pid, app, launch, executable };
          }
        }, () => {
          if (!receiver || !current() || !authorize()) return false;
          this.admitted = true;
          sideDiveDiagnostic("voice.approach.admitted", { utterance, action, source: target ? "transcript" : "audio",
            duringSpeech: !draft.signal.aborted, transcribed: !!draft.item.transcript }, this.trace);
          return true;
        });
        return { text: "", error: result.dispatch !== "sent",
          receipt: { dispatch: result.dispatch, no_replay: result.dispatch === "uncertain" } };
      });
    } finally {
      lease.retire();
      if (!result && this.admitted) result = { dispatch: "uncertain" };
      if (result && (result.dispatch !== "not_sent" || result.reason === "accessibility_denied")) {
        const step = nativeStep(command, desktop, mapped, result);
        if (target) step.row.speechTarget = target;
        this.steps.push(step);
        if (receiver && result.dispatch === "sent") position.record(step, receiver);
        this.seal();
      } else this.positioning = false;
      sideDiveDiagnostic("voice.approach.result", { utterance, action, source: target ? "transcript" : "audio",
        dispatch: result?.dispatch, reason: result?.reason }, this.trace);
    }
  }

  private async run(draft: VoiceDraft, controller: AbortController) {
    const started = performance.now();
    const signal = AbortSignal.any([controller.signal, this.o.signal]);
    const base = lineage(draft.text);
    const available = () => !signal.aborted && !this.sealed && (!draft.signal.aborted || this.ended) &&
      !draft.item.failed && !draft.item.withdrawn && !draft.item.outcome && this.o.current();
    const valid = () => available() && lineage(this.lastSnapshot ?? "").startsWith(base);
    const rebuilding = () => available() && base.startsWith(lineage(this.lastSnapshot ?? "")) && !valid();
    const { item: { channel, utterance } } = draft;
    // The model can act on a later instruction in a growing transcript.
    // A rewrite through delivered speech must be reconciled against the
    // receipts by the final task, never replayed as a new prefix.
    // The receipt owns the exact prefix, including periods, spacing
    // and original spelling. Compare only the remaining speech for work.
    const text = draft.text;
    // If ASR replaces a terminal stop as it appends another clause,
    // use the matching span from this revision. Never rewrite a name
    // while its exact boundary is still present in the transcript.
    const prior = this.handled;
    const handled = prior && !text.startsWith(prior) ? gestureWords(prior) : prior;
    if (prior && (!handled || !text.startsWith(handled) || !gestureWords(text.slice(handled.length)))) return;
    // Warm a real, read-only capture only for a nominated navigation
    // target. This overlaps grounding with the independent speech check.
    // A rejected candidate never gets an execution grant.
    let picture: ReturnType<DisplayPort["next"]> | undefined;
    const prepare = () => {
      if (!picture && !this.ended && valid()) {
        if (this.planning?.controller === controller) this.planning.locating = true;
        picture = this.o.display.next(signal, this.trace).catch(() => undefined);
      }
    };
    const look = (intent: Extract<Navigation, { mode: "look" }>) => {
      if (valid() && !handled && !this.steps.length && !draft.previous?.length && !draft.preceding?.length &&
          !this.planning?.locating) this.o.look?.(this.lastSnapshot === draft.text ? { ...draft, stable: this.stable } : draft, intent);
    };
    const intent = await this.o.choose({ ...draft, signal: this.reader.signal, handled,
      latest: () => {
        // Keep the same reader lifetime for updates from this source.
        // A changed source must remain visible to the ownership checks.
        const next = this.latest;
        return next?.signal === draft.signal ? { ...next, signal: this.reader.signal } : next;
      }, prepare, look }, signal);
    if (!valid()) return;
    // A read-only look can have started a picture without returning an
    // executable intent. An empty local result is not a model "wait".
    sideDiveDiagnostic("voice.lead.target", { channel, utterance, mode: intent?.mode ?? "none",
      elapsedMs: Math.round(performance.now() - started), chars: draft.text.length, stable: draft.stable }, this.trace);
    if (!intent || intent.mode === "listen") return;
    if (intent.mode === "look") return look(intent);
    if (intent.mode === "approach") {
      if (handled || this.steps.length || draft.previous?.length || draft.preceding?.length ||
          !this.o.approach || !draft.item.offersScope || intent.reviewed !== draft.text ||
          !intent.target.trim() || !draft.text.includes(intent.target) || this.lastSnapshot !== draft.text) return;
      const position = await Promise.race([this.o.approach(draft, intent.action), new Promise<undefined>(resolve =>
        signal.addEventListener("abort", () => resolve(undefined), { once: true }))]);
      if (!position) return;
      return this.position(draft, position, intent.action, signal,
        () => valid() && this.lastSnapshot === draft.text && sameAudio(draft), intent.target);
    }
    if (this.ended && intent.mode !== "gesture") return;
    if (handled && !draft.text.includes(intent.target, handled.length)) return;
    const gesture = intent.mode === "gesture";
    if (gesture && (handled || this.steps.length || draft.previous?.length || draft.preceding?.length ||
        intent.reviewed !== draft.text || !draft.text.includes(intent.target) ||
        (intent.action === "drag" && (!intent.source || !draft.text.includes(intent.source))))) return;
    // Keep one read-only validation in flight while locating the target.
    // Any later revision revokes it synchronously, including an appended
    // negation that preserves every word in the original request.
    let reviewDraft = draft;
    let reviewed = intent.reviewed ?? draft.text;
    let pending: Promise<boolean> | undefined;
    let verifier: AbortController | undefined;
    const refresh = (value: VoiceDraft) => {
      if (this.admitted || !intent.confirm) return;
      verifier?.abort();
      pending = undefined;
      if (rebuilding()) {
        // The next revision wakes this waiter. A stop, takeover or end
        // of speech also wakes it. Reconfirm even an identical restoration.
        reviewed = "";
        const probe = verifier = new AbortController();
        const read = AbortSignal.any([signal, draft.signal, probe.signal]);
        pending = new Promise<boolean>(resolve => {
          if (read.aborted) resolve(false);
          else read.addEventListener("abort", () => resolve(false), { once: true });
        });
        return;
      }
      if (value.text === reviewed || !valid()) return;
      const probe = verifier = new AbortController();
      const read = AbortSignal.any([signal, draft.signal, probe.signal]);
      pending = new Promise<boolean>(resolve => {
        const timer = setTimeout(() => {
          if (read.aborted || !valid()) return resolve(false);
          void intent.confirm!(value, read).then(ok => {
            if (ok && !read.aborted && this.lastSnapshot === value.text) {
              reviewDraft = value;
              reviewed = value.text;
              resolve(true);
            } else resolve(false);
          }, () => resolve(false));
        }, 35);
        timer.unref?.();
        read.addEventListener("abort", () => { clearTimeout(timer); resolve(false); }, { once: true });
      });
    };
    this.revisionChanged = refresh;
    if (this.latest) refresh(this.latest);
    // This read owns no input. Do not make an arriving delegation wait
    // for the model here. It can take the same in-flight reply itself.
    let ground: Awaited<ReturnType<SpeechPicture["candidate"]>>;
    if (gesture) {
      const task = this.o.candidate?.(draft, intent.action);
      if (!task || signal.aborted) return;
      ground = await Promise.race([task, new Promise<undefined>(resolve =>
        signal.addEventListener("abort", () => resolve(undefined), { once: true }))]);
      if (!ground || !valid()) return;
    }
    const candidate = ground?.desktop ?? await picture;
    if (!valid()) return;
    const desktop = candidate?.current() ? candidate : await this.o.display.next(signal, this.trace);
    if (!desktop?.current() || !valid()) return;
    const last = this.steps.at(-1);
    if (last?.row.result === "uncertain" || (last?.afterMs != null &&
        (desktop.layout.displays.find(d => d.role === "main")?.captureTime ?? 0) <= last.afterMs)) return;
    let proposal: DisplayCommand | undefined;
    sideDiveDiagnostic("voice.lead.planning", { channel, utterance, chars: draft.text.length,
      stable: draft.stable, previous: this.steps.length }, this.trace);
    if (gesture) {
      proposal = ground?.command;
    } else if (intent.mode === "open_app") {
      proposal = { op: "open_app", name: intent.target };
    } else {
      // A correction can also be appended to a growing transcript. The
      // grounding decision gets everything heard by the time of the frame.
      const current = this.latest ?? draft;
      if (!intent.confirm) {
        reviewDraft = current;
        reviewed = current.text;
      }
      for await (const item of this.o.plan({
        ...this.o.context(), submissionID: this.trace, fromVoice: true, guideOnly: false,
        instruction: current.text, precedingSpeech: current.preceding,
        speaking: { target: intent.target, ...(intent.mode === "scroll" && { direction: intent.direction }) },
        desktop, freshVisual: true, displayHistory: this.steps.map(step => step.row),
      }, signal)) {
        if (!valid()) return;
        if (!item.displayCommand) continue;
        if (proposal) return;
        if (intent.mode === "scroll") {
          if (wheelDirection(item.displayCommand) !== intent.direction) return;
        } else if (item.displayCommand.op !== "move") return;
        proposal = item.displayCommand;
      }
    }
    if (!proposal || !valid() || !desktop.current()) return;
    const currentSpeech = () => valid() && this.lastSnapshot === reviewed &&
      (sameAudio(reviewDraft) || (gesture && draft.item.transcript === reviewed)) &&
      (gesture ? ground?.current() === true && (draft.item.transcript != null
        ? draft.item.transcript === reviewed : !this.ended && this.stable >= gestureWords(reviewed).length)
        : !this.ended && !draft.signal.aborted);
    // Models may beat the last ASR packet. Keep only this exact proposal
    // until stable, corrected, revoked, or claimed by the ordinary turn.
    if (gesture && valid() && this.lastSnapshot === reviewed && !draft.item.transcript &&
        !currentSpeech() && ground?.current()) {
      await new Promise<void>(resolve => {
        this.wake = resolve;
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      this.wake = undefined;
    }
    const validate = async () => {
      while ((valid() || rebuilding()) && !currentSpeech() && pending) {
        const required = pending;
        const confirmed = await required;
        if (pending !== required) continue;
        // A resolved confirmation predates any later acoustic restart.
        // Only a newly issued check can make progress from that point.
        pending = undefined;
        if (!confirmed) return false;
      }
      return currentSpeech() && desktop.current();
    };
    if (!await validate()) return;
    const command = proposal;
    sideDiveDiagnostic("voice.lead.proposal", { channel, utterance, command: command.op,
      elapsedMs: Math.round(performance.now() - started) }, this.trace);
    if (displayConfirmation(command)) return;
    if (intent.mode === "gesture") {
      if (command.op !== intent.action) return;
    } else if (command.op !== "move" && command.op !== "open_app" && command.op !== "scroll") return;
    const grid = commandGrid(command);
    if (grid && grid.some((n, axis) => n !== desktop.layout.size[axis])) return;
    const mapped = mapDisplayInput(command, desktop);
    if (!mapped || "peek" in mapped || !valid()) return;
    const lease = this.o.acquire(this.trace);
    if (!lease) return;
    let result: DisplayResult | undefined;
    try {
      const active = AbortSignal.any([lease.live.begin(), signal]);
      await lease.live.dispatch(gesture && mapped.step.op !== "open_app" ? mapped.step : command.op, async authorize => {
        // Another ASR burst can arrive during the receiver check. Retain
        // the same unused ticket only if we declined it ourselves before
        // authorize(), the driver confirms no input and the latest speech
        // independently reaffirms this exact navigation. Release receiver
        // access first and repeat *all* checks against the original frame.
        let interrupted: boolean;
        do {
          interrupted = false;
          result = await this.o.display.execute({ ...mapped, fromPreview: true }, desktop, active, this.trace, async () => undefined, () => {
            if (!currentSpeech()) {
              interrupted = !!pending && (valid() || rebuilding()) && !this.admitted;
              return false;
            }
            if (!desktop.current() || !authorize()) return false;
            this.admitted = true;
            sideDiveDiagnostic("voice.lead.admitted", { channel, utterance, command: command.op,
              duringSpeech: !draft.signal.aborted, transcribed: !!draft.item.transcript }, this.trace);
            return true;
          });
          if (!interrupted || result.dispatch !== "not_sent" || active.aborted) break;
        } while (await validate() && !active.aborted);
        return { text: "", error: result.dispatch !== "sent",
          receipt: { dispatch: result.dispatch, no_replay: result.dispatch === "uncertain" } };
      });
    } finally {
      lease.retire();
      if (!result && this.admitted) result = { dispatch: "uncertain" };
      if (result) {
        const step = nativeStep(command, desktop, mapped, result);
        step.row.speechTarget = intent.target;
        this.steps.push(step);
        // A completed step consumes only its own spoken prefix. Keep
        // any already-heard remainder, preferring a newer ASR revision.
        if (result.dispatch === "sent") {
          const through = intent.through;
          this.handled = through && text.startsWith(through) && through.length > (handled?.length ?? 0) ? through : text;
          if (this.handled.length < text.length && !this.latest && valid()) this.latest = draft;
        }
        if (result.dispatch === "uncertain" ||
            result.dispatch === "not_sent" && result.reason === "accessibility_denied") this.seal();
        sideDiveDiagnostic("voice.lead.result", { channel, utterance, command: command.op,
          foregroundDisplayID: result.foregroundDisplayID,
          dispatch: result.dispatch, reason: result.reason, duringSpeech: !draft.signal.aborted,
          elapsedMs: Math.round(performance.now() - started) }, this.trace);
      }
    }
  }
}
