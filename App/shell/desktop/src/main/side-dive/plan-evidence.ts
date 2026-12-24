import { isDeepStrictEqual } from "node:util";
import { isInput, sameWindow, type Frame, type Receipt, type Step, type View } from "./contract.js";
import { commandSummary, type ConfirmedCommand } from "./feedback.js";
import { retainedPicture } from "./sequence.js";
import { hasInputBoundary, inputStatus } from "./input-boundary.js";
import type { LivePicture } from "./live-observation.js";
import type { Conversation, Request } from "./model-protocol.js";
import type { SessionVersion } from "./session-context.js";

const jpeg = /^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/u;
const integer = (n: number | undefined): n is number => n != null && Number.isSafeInteger(n) && n >= 0;
const positive = (n: number | undefined): n is number => integer(n) && n > 0;
type Size = readonly [number, number];
type VideoFrame = Frame & Required<Pick<Frame, "generation" | "revision" | "captureTime" | "capturedAt" | "pictureSize">>;
type Observed = Request & { submissionID: string; view: View & { frame: VideoFrame } };
const sameSize = (a?: Size, b?: Size) => !!a && !!b && a[0] === b[0] && a[1] === b[1];

// Only versions issued within the same uninterrupted intent can be
// compared. Matching serial numbers or a copy of a snapshot are insufficient.
const scopes = new WeakMap<SessionVersion, PlanScope>();
export class PlanScope {
  latest?: SessionVersion;
  owns(snapshot: SessionVersion) { return scopes.get(snapshot) === this; }
  record(snapshot: SessionVersion) {
    if (scopes.has(snapshot)) throw Error("Planning version already recorded");
    this.latest = snapshot;
    scopes.set(snapshot, this);
  }
}

function sameIntent(base?: SessionVersion, next?: SessionVersion): boolean {
  if (!base || !next) return !base && !next;
  const scope = scopes.get(base);
  const action = next.actions.at(-1);
  return !!scope && scope.owns(next) && scope.latest === next &&
    !base.speech && !next.speech && base.version < next.version &&
    base.revision === next.revision && base.intent === next.intent &&
    next.actionCount === base.actionCount + 1 &&
    // The bounded history may have evicted its oldest entry.
    next.actions.slice(0, -1).every((entry, i, prefix) => base.actions.at(i - prefix.length) === entry) &&
    (action?.state === "sent" || action?.state === "confirmed");
}

function delivered(receipt: Receipt) {
  return receipt.dispatch === "sent" && !receipt.no_replay &&
    (receipt.text_effect == null || receipt.text_effect === "matched");
}

// The original and final observations are host views. A picture generated
// below has neither the observation token nor the frame needed to pass here.
function observed(r: Request): r is Observed {
  const v = r.view, f = v?.frame;
  if (!r.submissionID?.trim() || !r.instruction.trim() || r.partialSpeech || r.pendingAction || r.guideOnly ||
      !v?.app || !v.observation || !v.videoPicture || !v.image || !f || f.inspection ||
      f.pid !== v.pid || f.window !== v.window || !positive(f.pid) || !positive(f.window) ||
      !v.rect.every((n, i) => Math.abs(n - f.rect[i]) < 1) ||
      !integer(f.generation) || !positive(f.revision) || !positive(f.captureTime) ||
      !integer(f.retiredCaptureTime ?? 0) || (f.retiredCaptureTime ?? 0) >= f.captureTime || !Number.isFinite(f.time) ||
      f.capturedAt == null || f.capturedAt > f.time + 0.05 || !f.pictureSize ||
      (v.pictureSize && !sameSize(v.pictureSize, f.pictureSize)) ||
      r.omitFrameTime || (r.captureTime != null && r.captureTime !== f.captureTime) ||
      !hasInputBoundary(f) || inputStatus(f) !== "ready") return false;
  return !r.taskState?.length || r.taskState.some(t => t.id === r.taskID && t.state === "active" && !t.hidden);
}

function follows(source: VideoFrame, p: LivePicture): p is LivePicture & { pictureSize: Size } {
  // NTP capture IDs and the helper's monotonic uptime are separate clocks.
  return p.pid === source.pid && p.window === source.window && p.generation === source.generation &&
    positive(p.revision) && p.revision > source.revision &&
    positive(p.captureTime) && p.captureTime > source.captureTime &&
    Number.isFinite(p.capturedAt) && p.capturedAt > Math.max(source.time, source.capturedAt) &&
    !!p.pictureSize && p.pictureSize.every(positive) && sameSize(source.pictureSize, p.pictureSize) &&
    p.image.length <= 2_700_100 && jpeg.test(p.image);
}

function belongs(entry: ConfirmedCommand, submissionID: string) {
  const source = entry.source;
  return integer(entry.id) && delivered(entry.receipt) && (!source ||
    (source.submissionID === submissionID && source.app === entry.app && source.window === entry.window));
}

// Keep the capture clock separate from native event time. This tells
// stateless and retained models alike when the window actually advanced.
// A different capture ID alone is not a change, and a change of content
// does not identify its cause or prove that an intended effect occurred.
export type ScreenTransition = Readonly<{
  fromCapture: number; toCapture: number; revisionChanged: boolean;
  anchor: "decision" | "preflight"; commandID?: string;
}>;

export function afterDispatch(before: Frame | undefined, view: View | undefined, entry: ConfirmedCommand | undefined,
                              submission: string): ScreenTransition | undefined {
  const f = view?.frame;
  if (!before || !f || !entry || !view?.videoPicture || !view.image || !view.observation ||
      f.inspection || before.inspection || entry.receipt !== view.receipt || !belongs(entry, submission) ||
      view.pid !== f.pid || view.window !== f.window || entry.app !== view.app || entry.window !== view.window ||
      !hasInputBoundary(before) || !hasInputBoundary(f) || inputStatus(before, f) !== "ready" ||
      before.inputRevision !== f.inputRevision || !retainedPicture(before, f) ||
      !positive(before.captureTime) || !positive(f.captureTime) || f.captureTime <= before.captureTime ||
      !positive(before.revision) || !positive(f.revision) || !Number.isFinite(before.time) ||
      f.capturedAt == null || !Number.isFinite(f.capturedAt) || f.capturedAt <= before.time ||
      !integer(entry.timestamp) || Math.round(f.capturedAt * 1e6) <= entry.timestamp ||
      entry.timestamp < Math.round(before.time * 1e6)) return;
  return Object.freeze({ anchor: "preflight", commandID: entry.commandID,
    fromCapture: before.captureTime, toCapture: f.captureTime, revisionChanged: f.revision > before.revision });
}

// Exactly one newly delivered input. A retained AX token or replacement
// with an equal-looking receipt is never evidence of this dispatch.
function appended(base: Observed, entries: readonly ConfirmedCommand[], view: View,
                  receipt: Receipt, through: number) {
  const prior = base.recentCommands ?? [], action = entries.at(-1);
  return !!action && entries.length === prior.length + 1 && action.receipt === receipt &&
    view.receipt === receipt && action.app === view.app && action.window === view.window &&
    belongs(action, base.submissionID) && isInput(action.command) && integer(action.timestamp) &&
    action.timestamp >= Math.round(base.view.frame.capturedAt * 1e6) &&
    action.timestamp <= Math.round(through * 1e6) &&
    prior.every((entry, i) => entry === entries[i] && entry.id < action.id && belongs(entry, base.submissionID));
}

// SideDiveSession.note appends one device receipt and keeps 30 entries.
// Only that append may evict a message, and every retained message must
// match. The receipt itself is checked by identity in appended().
function sameHistory(before: readonly Conversation[], after: readonly Conversation[], action?: ConfirmedCommand) {
  if (isDeepStrictEqual(before, after)) return true;
  const tail = after.at(-1), dropped = before.length === 30 ? 1 : 0;
  if (!action || tail?.speaker !== "device" || after.length !== before.length + 1 - dropped ||
      !isDeepStrictEqual(before.slice(dropped), after.slice(0, -1))) return false;
  try { return JSON.parse(tail.message)?.id === action.id; }
  catch { return false; }
}

// Reconstruct a baseline for the next command of the SAME reply. No new
// model call, no retained voice or typing hooks, and no fabricated picture
// for a metadata-only button token. The view stays local to the host.
export function followingInput(base: Request, view: View, commands: readonly ConfirmedCommand[],
                               conversation: readonly Conversation[], receipt: Receipt): Request | undefined {
  if (!observed(base) || base.previousInputPending || base.clipboard || base.pacing || base.earlier || base.later ||
      base.typing?.unfinished || base.view.liveSheet || view.liveSheet || view.unsafePasteSelection ||
      !sameHistory(base.conversation, conversation, commands.at(-1))) return;
  const next: Request = {
    submissionID: base.submissionID, instruction: base.instruction, fromVoice: base.fromVoice,
    taskID: base.taskID, taskState: base.taskState, preferences: base.preferences, target: base.target,
    en: base.en, guideOnly: base.guideOnly, previousActions: base.previousActions,
    previousWindows: base.previousWindows?.map(({ app, content }) => ({ app, content })),
    recentCommands: commands.slice(), conversation: conversation.slice(), view,
    pixels: true, captureTime: view.frame?.captureTime,
  };
  if (!observed(next)) return;
  const first = base.view.frame, last = next.view.frame;
  if (base.view.app !== view.app || view.observation === base.view.observation ||
      !sameWindow(first, last) || first.generation !== last.generation ||
      first.inputRevision !== last.inputRevision || inputStatus(first, last) !== "ready" ||
      !sameSize(first.pictureSize, last.pictureSize) || last.revision < first.revision ||
      last.captureTime <= first.captureTime || (last.retiredCaptureTime ?? 0) >= first.captureTime ||
      last.capturedAt <= Math.max(first.time, first.capturedAt) ||
      !appended(base, commands, view, receipt, last.capturedAt)) return;
  return next;
}

// Construct the planner input from evidence only. In particular, never
// spread an actual View, a typing writer or a live user-input capability.
export function inFlightRequest(base: Request, picture: LivePicture, step: Step,
                                revision: number, sequence: number): Request | undefined {
  if (!observed(base) || !isInput(step) || !integer(revision) || !integer(sequence) ||
      !follows(base.view.frame, picture) || base.recentCommands?.some(entry => !belongs(entry, base.submissionID))) return;
  const [width, height] = picture.pictureSize;
  const app = base.view.app;
  return {
    // The panel must rebind this evidence to a new version. Until then
    // it carries only the identity of the plan that issued the input.
    sessionContext: base.sessionContext,
    submissionID: base.submissionID, instruction: base.instruction, fromVoice: base.fromVoice,
    taskID: base.taskID, taskState: base.taskState?.map(task => ({ ...task })),
    conversation: base.conversation.slice(), previousActions: base.previousActions?.slice(),
    recentCommands: base.recentCommands?.slice(),
    previousWindows: base.previousWindows?.map(({ app, content }) => ({ app, content })),
    target: base.target?.app === app ? { app, name: base.target.name } : undefined,
    preferences: { ...base.preferences }, en: base.en, guideOnly: base.guideOnly,
    pixels: true, freshVisual: true, captureTime: picture.captureTime,
    screenTransition: Object.freeze({ anchor: "decision", fromCapture: base.view.frame.captureTime,
      toCapture: picture.captureTime, revisionChanged: true }),
    view: {
      app, pid: picture.pid, window: picture.window, observation: "", text: "", elements: {},
      rect: [0, 0, width, height], imageSize: [width, height], pictureSize: [width, height],
      image: picture.image, videoPicture: true,
    },
    pendingAction: { revision, sequence, command: commandSummary(step) },
  };
}

function sameContext(base: Request, next: Request) {
  return sameIntent(base.sessionContext, next.sessionContext) &&
    base.submissionID === next.submissionID && base.instruction === next.instruction &&
    base.taskID === next.taskID && base.fromVoice === next.fromVoice && base.en === next.en &&
    base.target?.app === next.target?.app && base.target?.name === next.target?.name &&
    isDeepStrictEqual(base.preferences, next.preferences) &&
    sameHistory(base.conversation, next.conversation, next.recentCommands?.at(-1)) &&
    isDeepStrictEqual(base.taskState, next.taskState) &&
    isDeepStrictEqual(base.previousActions ?? [], next.previousActions ?? []) &&
    isDeepStrictEqual(base.previousWindows ?? [], next.previousWindows ?? []);
}

// Only compare evidence. The action owner checks the ticket and revision,
// and the normal planner/executor still validates every newly proposed step.
export function canAdopt(base: Request, picture: LivePicture, receipt: Receipt, request: Request): boolean {
  if (!observed(base) || !observed(request) || !delivered(receipt) || !sameContext(base, request)) return false;
  const first = base.view.frame, v = request.view, last = v.frame;
  if (!follows(first, picture)) return false;
  if (request.speechID || base.clipboard || request.clipboard || base.pacing || request.pacing ||
      base.earlier || base.later || request.earlier || request.later || v.liveSheet || v.unsafePasteSelection ||
      base.typing?.unfinished || (request.typing && (request.typing === base.typing ||
        request.typing.unfinished || !v.liveEditor))) return false;
  const entries = request.recentCommands ?? [];
  if (!appended(base, entries, v, receipt, picture.capturedAt) ||
      (request.sessionContext && request.sessionContext.actions.at(-1)?.op !== entries.at(-1)?.command.op)) return false;
  // A repaint back to the same pixels is not the same revision. A fresh
  // post-receipt capture is required even if the content never changed.
  return v.app === base.view.app && v.observation !== base.view.observation &&
    sameWindow(first, last) && last.generation === picture.generation && last.revision === picture.revision &&
    last.inputRevision === first.inputRevision && inputStatus(first, last) === "ready" &&
    last.captureTime > picture.captureTime && (last.retiredCaptureTime ?? 0) < picture.captureTime &&
    last.capturedAt > picture.capturedAt && sameSize(picture.pictureSize, last.pictureSize) &&
    v.image === picture.image;
}
