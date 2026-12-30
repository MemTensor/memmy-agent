import type { SideDiveSpeed } from "@memmy/desktop-interface";
import { z } from "zod";
import type { NativeControlsOwner, NativeControlsService } from "../native-controls-service.js";
import type { WindowWatch } from "./watch.js";
import type { DesktopObservation } from "./desktop-vision.js";
import { desktopPictureTarget } from "./desktop-picture.js";
import type { Step } from "./contract.js";
import { sideDiveDiagnostic } from "./diagnostics.js";

const textEffect = z.enum(["matched", "changed", "unchanged", "unknown"]);
export type TextEffect = z.infer<typeof textEffect>;
const runningReceiver = z.object({
  ok: z.literal(true), app: z.string().min(1).max(256), pid: z.number().int().positive(),
  launch: z.number().finite().positive(), executable: z.string().min(1).max(4096),
  launcherKind: z.enum(["application", "folder", "item"]).optional(), titleVerified: z.literal(true).optional(),
  // Local observation only. A previous editor's identity and contents
  // are neither a grant nor a veto for an input on the current picture.
  sameEditorState: z.boolean().optional(),
  reviewStamp: z.string().uuid().optional(), editorStamp: z.string().uuid().optional(),
  name: z.string().min(1).max(256), label: z.string().max(512).optional(),
});
// An installed bundle has no PID or launch time until LaunchServices
// starts it. Never manufacture a process identity to satisfy the schema.
export const receiverSchema = z.union([
  runningReceiver.extend({ unlaunched: z.never().optional() }),
  runningReceiver.extend({ unlaunched: z.literal(true), pid: z.never().optional(), launch: z.never().optional(),
    label: z.never().optional(), titleVerified: z.never().optional(), launcherKind: z.never().optional() }),
]);
export type Receiver = z.infer<typeof receiverSchema>;
const afterMs = z.number().int().nonnegative().optional();
const reason = z.string().regex(/^[a-z_]{1,64}$/).optional();
const toggleReceipt = z.object({ before: z.boolean(), after: z.boolean() }).strict();
export type ToggleReceipt = z.infer<typeof toggleReceipt>;
const position = z.number().min(0).max(1);
const scrollPosition = z.object({ axis: z.enum(["x", "y"]), before: position, after: position }).strict();
export type ScrollPosition = z.infer<typeof scrollPosition>;
const scrollArea = z.tuple([z.number().finite(), z.number().finite(), z.number().positive(), z.number().positive()]);
export const dispatchSchema = z.discriminatedUnion("ok", [
  z.object({ok: z.literal(false), dispatch: z.enum(["not_sent", "uncertain"]).default("not_sent"), reason, afterMs,
    dragReleased: z.literal(true).optional() }),
  z.object({ok: z.literal(true), dispatch: z.literal("sent"), reason, afterMs,
    textEffect: textEffect.optional(), foreground: z.literal(true).optional(),
    foregroundDisplayID: z.number().int().positive().max(0xffffffff).optional().catch(undefined),
    toggle: toggleReceipt.optional().catch(undefined),
    scrollPosition: scrollPosition.optional().catch(undefined), scrollArea: scrollArea.optional().catch(undefined) }),
]);
export type ReceiverIdentity = Pick<Receiver, "pid" | "app" | "executable" | "launch">;
export type EditorMark = ReceiverIdentity & { editorStamp: string };
function sameProcess(a: Receiver, b: ReceiverIdentity) {
  return a.app === b.app && a.pid === b.pid && a.launch === b.launch && a.executable === b.executable;
}
export type DesktopInput = {
  reviewRequested?: true; reviewStamp?: string;
  // Local observation before the launcher relinquished keyboard focus.
  panelRevision?: number;
  action: "click" | "move" | "drag" | "scroll" | "key" | "type" | "hotkey" | "open_app";
  displayID: number; generation: number; revision: number; inputRevision: number; speed?: SideDiveSpeed;
  name?: string; expectedTitle?: string; x?: number; y?: number; toX?: number; toY?: number; dx?: number; dy?: number;
  button?: "left" | "right" | "middle"; count?: number; modifiers?: string[]; key?: string; text?: string; lineBreak?: "shift+enter";
};
export type DisplayResult = {
  dispatch: "sent" | "not_sent" | "uncertain"; reason?: string; afterMs?: number;
  foregroundDisplayID?: number;
  dragReleased?: true;
  textEffect?: TextEffect; targetLabel?: string; titleVerified?: true; foreground?: boolean; hit?: Receiver["launcherKind"]; toggle?: ToggleReceipt; scrollPosition?: ScrollPosition;
  scrollArea?: z.infer<typeof scrollArea>;
};
export type MappedInput = {
  input: DesktopInput; step: Step | {op: "open_app"; name: string}; points: [number, number][];
  // A prediction made during speech is reusable only while its
  // observation is current. A miss returns to the normal live planner.
  fromPreview?: true;
  // A frame-local control or text handle must still refer to the
  // pictured target. This cannot rebind the input or grant permission.
  targetPresent?(fresh: DesktopObservation): boolean;
  // Local evidence from an earlier pointer placement. Never a grant.
  expectedReceiver?: ReceiverIdentity;
  sampledPointer?: readonly [number, number];
};
const dragFailures = new Set(["drag_destination_changed", "desktop_picture_changed", "user_input_changed",
  "input_cancelled", "no_receipt", "dispatch_failed", "input_monitor_unavailable", "accessibility_denied"]);
export type DispatchObserved = (startedAt: number, status: DisplayResult["dispatch"], blockedReason?: string) => void;
export interface DisplayPort {
  compareEditor?(view: DesktopObservation, signal: AbortSignal, trace: string,
    earlier: ReadonlyMap<string, EditorMark>): Promise<"unchanged" | "changed" | "unavailable" | undefined>;
  rememberEditor?(view: DesktopObservation, signal: AbortSignal, trace: string): Promise<EditorMark | undefined>;
  next(signal: AbortSignal, trace: string, displayID?: number, inspect?: boolean, expectedTitle?: string, afterMs?: number): Promise<DesktopObservation | undefined>;
  execute(mapped: MappedInput, observation: DesktopObservation, signal: AbortSignal, trace: string,
    review: (target: Receiver) => Promise<true | void>, authorize: () => boolean, observedDispatch?: DispatchObserved): Promise<DisplayResult>;
}

export function displayPort(o: {
  current(): boolean;
  beforeInput(): "released" | "retained" | void;
  speed?(): SideDiveSpeed;
  avoidEditor?(bounds: NonNullable<DesktopObservation["editorBounds"]>): void;
  pointerScope?<T>(input: DesktopInput, send: () => Promise<T>): Promise<T>;
  next: DisplayPort["next"];
  followForeground?(displayID: number, origin: DesktopObservation): void;
  feed: Pick<WindowWatch, "desktopTarget" | "desktopInput"> & Partial<Pick<WindowWatch, "desktopEditor" | "currentDesktopInput" | "appTrace">>;
  controls: Pick<NativeControlsService, "withSideDiveReceiver">;
  owner: NativeControlsOwner & { sessionId: string };
}): DisplayPort {
  return {
    next: o.next,
    async rememberEditor(view, signal, trace) {
      const read = o.feed.desktopEditor?.bind(o.feed);
      const current = () => !signal.aborted && o.current() && view.current();
      const inputRevision = view.boundary?.inputRevision;
      if (!read || view.keyboardFocus?.kind !== "editor" || inputRevision == null || !current()) return;
      const frame = { generation: view.layout.generation, revision: view.layout.revision, inputRevision };
      // Identify the observed editor first. Local comparison of its contents
      // requires the same app policy and ownership as the eventual input.
      const owner = await read(frame, signal, trace);
      if (!owner || owner.unlaunched || !current()) return;
      return o.controls.withSideDiveReceiver({ ...o.owner, turnId: trace }, owner, current, signal, async () => {
        if (!current()) return;
        const mark = await read(frame, signal, trace, owner);
        if (!mark?.editorStamp || !sameProcess(mark, owner) || !current()) return;
        const { app, pid, launch, executable, editorStamp } = mark;
        return { app, pid, launch, executable, editorStamp };
      });
    },
    async compareEditor(view, signal, trace, earlier) {
      const read = o.feed.desktopEditor?.bind(o.feed);
      const current = () => !signal.aborted && o.current() && view.current();
      const inputRevision = view.boundary?.inputRevision;
      if (!read || !earlier.size || inputRevision == null || view.keyboardFocus?.kind !== "editor" || !current()) return;
      const frame = { generation: view.layout.generation, revision: view.layout.revision, inputRevision };
      const owner = await read(frame, signal, trace);
      const mark = owner && earlier.get(owner.app);
      if (!owner || !mark || !current()) return;
      if (!sameProcess(owner, mark)) return "changed";
      return o.controls.withSideDiveReceiver({ ...o.owner, turnId: trace }, owner, current, signal, async () => {
        if (!current()) return;
        const result = await read(frame, signal, trace, owner, mark.editorStamp);
        if (!current() || !result || result.sameEditorState == null || !sameProcess(result, owner)) return "unavailable" as const;
        return result.sameEditorState ? "unchanged" as const : "changed" as const;
      });
    },
    async execute({input, points, sampledPointer, expectedReceiver, fromPreview, targetPresent}, observed, signal, trace, review, authorize, observedDispatch) {
      const stale = {dispatch: "not_sent" as const, reason: "changed"};
      const current = () => !signal.aborted && o.current() && observed.current();
      if (!current()) return stale;
      const focus = o.beforeInput();
      const keyboard = input.action === "key" || input.action === "type";
      const changed = { dispatch: "not_sent" as const, reason: "keyboard_target_changed" };
      if ((keyboard || input.action === "hotkey") && focus === "retained") return changed;
      if (keyboard && focus === "released") {
        // The pictured first responder may have been our own floating
        // editor. Resolve the document only after the panel has let go.
        // Never rebind a rejected action or adopt a new physical input.
        const prior = observed;
        const next = await o.next(signal, trace, undefined, false, undefined, prior.layout.captureTime);
        if (!next || !current() || !next.current() || next.layout.generation !== input.generation ||
            next.layout.activeDisplayID !== input.displayID || next.layout.topology !== prior.layout.topology ||
            next.layout.revision <= input.revision) return changed;
        if (next.boundary?.inputRevision !== input.inputRevision ||
            next.boundary.keysDown !== false || next.boundary.buttonsDown !== false)
          return { dispatch: "not_sent", reason: "user_input_changed" };
        input = { ...input, panelRevision: input.revision, revision: next.layout.revision };
        observed = next;
        sideDiveDiagnostic("desktop.keyboard_handoff", { command: input.action, panelRevision: input.panelRevision,
          revision: input.revision, displayID: input.displayID }, trace);
      }
      if (input.x != null && o.speed) input = { ...input, speed: o.speed() };
      // Only borrow our own hit regions during hit-testing and delivery.
      // No outstanding review can leave a user-facing control disabled.
      const scoped = <T>(send: () => Promise<T>) => input.x != null && o.pointerScope
        ? o.pointerScope(input, send) : send();
      const started = performance.now();
      const target = await scoped(() => current() ? o.feed.desktopTarget(input, signal, trace) : Promise.resolve(undefined));
      const targeted = performance.now();
      if (input.action === "open_app") o.feed.appTrace?.("app_target", target?.ok ? "verified" : "rejected",
        { targetMs: Math.round(targeted - started) });
      if (!target) return {dispatch: "not_sent", reason: "target_unavailable"};
      if (!target.ok) return {dispatch: "not_sent", reason: target.reason};
      if (target.unlaunched && input.action !== "open_app") return stale;
      if (expectedReceiver && !sameProcess(target, expectedReceiver))
        return { dispatch: "not_sent", reason: "pointer_receiver_changed" };
      if (!current()) return stale;
      const approved = await review(target);
      if (approved && o.beforeInput() === "retained" && (keyboard || input.action === "hotkey")) return changed;
      if (!current()) return stale;
      let admitted = false, dispatchAt: number | undefined;
      const report = (status: DisplayResult["dispatch"], reason?: string) => {
        if (dispatchAt == null) return;
        try {
          if (input.action === "drag" && status === "uncertain")
            observedDispatch?.(dispatchAt, status, reason && dragFailures.has(reason) ? reason : "unknown");
          else observedDispatch?.(dispatchAt, status);
        } catch { /* Diagnostics cannot change dispatch. */ }
      };
      const accessStart = performance.now();
      try {
        const receipt = await o.controls.withSideDiveReceiver({ ...o.owner, turnId: trace }, target, current, signal, async (): Promise<DisplayResult> => {
          const authorized = performance.now();
          if (input.action === "open_app") o.feed.appTrace?.("app_access", "granted",
            { accessMs: Math.round(authorized - accessStart) });
          // With a native frame and input serial the helper resolves the
          // live receiver twice. A cursor-relative gesture or a UI reply
          // needs a new sample. An ordinary pixel repaint needs neither a
          // second JPEG nor a fixed color threshold for the action.
          const serial = !approved && !fromPreview && !sampledPointer && !targetPresent && !!o.feed.currentDesktopInput;
          if (serial && !o.feed.currentDesktopInput!(input.inputRevision))
            return { dispatch: "not_sent", reason: "user_input_changed" };
          const fresh = serial ? observed : await o.next(signal, trace, undefined, points.length ? observed.inspection : false);
          const captured = performance.now();
          if (!fresh || !current() || !fresh.current() || fresh.layout.generation !== input.generation ||
              fresh.layout.activeDisplayID !== input.displayID || fresh.boundary?.inputRevision == null ||
              fresh.boundary.keysDown !== false || fresh.boundary.buttonsDown !== false ||
              points.some(point => desktopPictureTarget(observed.layout, fresh.currentLayout() ?? fresh.layout, point)?.kind !== "point"))
            return stale;
          if (fromPreview && !observed.unchanged?.(fresh, points))
            return { dispatch: "not_sent", reason: "preview_changed" };
          if (sampledPointer && (!fresh.layout.cursorPosition || fresh.layout.cursorDisplayID !== input.displayID ||
              fresh.layout.cursorPosition.some((v, i) => Math.abs(v - sampledPointer[i]) > 1)))
            return { dispatch: "not_sent", reason: "pointer_changed" };
          // The user's approval is itself a new physical input. A changed
          // boundary invalidates ordinary proposals. For an explicit review,
          // re-hit the same receiver on the fresh image before admission.
          if (!approved && fresh.boundary.inputRevision !== input.inputRevision)
            return { dispatch: "not_sent", reason: "user_input_changed" };
          if (targetPresent && (!targetPresent(fresh) || (!target.titleVerified && !observed.unchanged?.(fresh, points))))
            return { dispatch: "not_sent", reason: "observation_changed" };
          if (approved) {
            input = { ...input, revision: fresh.layout.revision, inputRevision: fresh.boundary.inputRevision,
              ...(target.reviewStamp && { reviewStamp: target.reviewStamp }) };
            const checked = await scoped(() => current() ? o.feed.desktopTarget(input, signal, trace) : Promise.resolve(undefined));
            if (checked && !checked.ok) return { dispatch: "not_sent", reason: checked.reason };
            if (!checked || checked.pid !== target.pid || checked.app !== target.app ||
                checked.launch !== target.launch || checked.executable !== target.executable ||
                checked.label !== target.label || checked.titleVerified !== target.titleVerified || checked.launcherKind !== target.launcherKind) return stale;
          }
          const checkedAt = performance.now();
          const result = await scoped(async () => {
            // Passthrough may take a run-loop tick. Check revocation and
            // consume the single-use grant only at the dispatch boundary.
            if (!current() || !fresh.current() ||
                ((serial || targetPresent) && o.feed.currentDesktopInput?.(input.inputRevision) === false) ||
                !authorize()) return { ...stale, ok: false as const };
            admitted = true;
            if (keyboard && fresh.editorBounds) {
              try { o.avoidEditor?.(fresh.editorBounds); }
              catch { /* A closing overlay cannot change an admitted input. */ }
            }
            sideDiveDiagnostic("desktop.input_admitted", {
              targetMs: Math.round(targeted - started), accessMs: Math.round(authorized - targeted),
              boundToObservedFrame: serial, captureMs: Math.round(captured - authorized), checkMs: Math.round(checkedAt - captured),
              dispatchScopeMs: Math.round(performance.now() - checkedAt),
              command: input.action, targetPid: target.pid, app: target.app, displayID: input.displayID,
              generation: input.generation, revision: input.revision, x: input.x, y: input.y,
              dx: input.dx, dy: input.dy, launcherKind: target.launcherKind,
              titleCheck: input.expectedTitle ? (target.titleVerified ? "matched" : "unavailable") : undefined,
            }, trace);
            const start = performance.now();
            dispatchAt = Date.now();
            const delivery = await o.feed.desktopInput(input, target, signal, trace);
            if (input.action === "open_app") o.feed.appTrace?.("app_dispatch", delivery.dispatch,
              { dispatchMs: Math.round(performance.now() - start), foreground: Number("foreground" in delivery && !!delivery.foreground) });
            return delivery;
          });
          if (input.action === "open_app" && result.dispatch === "sent" &&
              (!("foreground" in result) || !result.foreground || result.afterMs == null))
            // A missing activation receipt tells us nothing about focus.
            // Only the helper can report its observed frontmost timeout.
            return { dispatch: "uncertain", reason: "application_activation_unconfirmed" };
          // The helper rechecks the receiver (including AX title) before
          // posting. Report what it actually hit, even for a pixel-only click.
          return {
            ...result,
            ...(target.launcherKind && { hit: target.launcherKind }),
            ...(result.dispatch === "sent" && input.action === "click" && target.label &&
              { targetLabel: target.label }),
            ...(result.dispatch === "sent" && target.titleVerified && input.expectedTitle &&
              { titleVerified: true as const }),
          };
        });
        // Both early speech and ordinary execution use this boundary. Only a
        // completed native activation can redirect observation. It grants no
        // pointer movement, keyboard focus, or authority over the next frame.
        if (input.action === "open_app" && receipt.dispatch === "sent" && receipt.foreground &&
            receipt.afterMs != null && receipt.foregroundDisplayID != null && current()) {
          o.followForeground?.(receipt.foregroundDisplayID, observed);
        }
        report(receipt.dispatch, receipt.reason);
        return receipt;
      } catch {
        report("uncertain", "no_receipt");
        if (input.action === "open_app") o.feed.appTrace?.("app_access", admitted ? "no_receipt" : "denied",
          { totalMs: Math.round(performance.now() - started) });
        return { dispatch: admitted ? "uncertain" : "not_sent", reason: admitted ? "no_receipt" : "access_denied" };
      }
    },
  };
}
