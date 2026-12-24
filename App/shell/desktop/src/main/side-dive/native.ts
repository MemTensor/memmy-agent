import { LiveAccessDeniedError, LiveAppBinding, type ProbeApp } from "./binding.js";
import { sideDiveDiagnostic } from "./diagnostics.js";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { z } from "zod";
import { DesktopToolsService } from "../desktop-tools-service.js";
import type { NativeControlsService } from "../native-controls-service.js";
import type { EmployeeLocalOwner } from "../employee-local-owner.js";
import { rectSchema } from "./watch.js";
import type { Outcome, Receipt, View } from "./contract.js";
import type { SideDiveSpeed } from "@memmy/desktop-interface";
import type { ClipboardBoundary } from "./clipboard.js";
type NativeClipboard = ClipboardBoundary & { targetPID: number };

const prefix = "mcp_memmate_computer_use_";
const dispatchSchema = z.object({
  actionDispatched: z.literal(true),
  pid: z.number().int().positive().optional(),
  targetWindowID: z.number().int().positive().optional(),
  liveDispatchTime: z.object({
    action: z.string(),
    startUs: z.number().int().safe().positive(),
    issuedUs: z.number().int().safe().positive(),
    source: z.enum(["event_post", "ax_request", "native_start"]),
  }).strict().refine(t => t.issuedUs >= t.startUs && (t.source !== "native_start" || t.startUs === t.issuedUs)),
});
const clipboardSchema = z.object({
  pid: z.number().int().positive(),
  targetWindowID: z.number().int().positive(),
  actionDispatched: z.literal(true),
  deliveryMethod: z.literal("app_post_keyboard"),
  liveClipboardGeneration: z.number().int().safe().positive(),
});
const choiceDispatch = z.object({
  // A file selection cannot authorize a key on a newly attached form.
  liveSheet: z.never().optional(),
  noReplay: z.literal(false).optional(),
  noActionDispatched: z.literal(false).optional(),
  userYield: z.literal(false).optional(),
  guardDispatch: z.never().optional(),
});
const fileCopySchema = choiceDispatch.extend({ liveFileCopy: z.literal(true) });
const selectionSchema = choiceDispatch.extend({
  actionDispatched: z.literal(true),
  deliveryMethod: z.literal("app_post_pointer"),
  liveSelection: z.object({
    source: z.string().min(1).max(128), from: z.string().regex(/^\d{1,9}$/u),
    observed: z.string().min(1).max(128), index: z.string().regex(/^\d{1,9}$/u),
  }).strict(),
});
// The helper can include arbitrary UI text in the actual tool failure.
// Only allowlisted branch identifiers belong in a diagnostic record.
const textFailure = z.object({
  textFailurePhase: z.enum(["validation", "dispatch", "readback"]),
  textFailureCode: z.enum(["invalid_arguments", "observation_changed", "target_window_unavailable",
    "target_not_focused", "key_window_mismatch", "input_withheld", "event_creation_failed", "receiver_changed",
    "paste_not_read", "delivery_unconfirmed", "readback_failed", "native_error"]),
  textDelivery: z.enum(["not_sent", "sent", "unknown"]),
});
const liveDispatchSchema = z.object({
  actionDispatched: z.boolean().optional(),
  noActionDispatched: z.boolean().optional(),
  noReplay: z.boolean().optional(),
  guardDispatch: z.unknown().optional(),
  userYield: z.boolean().optional(),
  pid: z.number().int().positive().optional(),
  targetWindowID: z.number().int().positive().optional(),
  liveDispatchTime: z.object({ action: z.string() }).optional(),
});
const liveWriteSchema = z.object({
  liveWrittenObservation: z.string().min(1).max(128),
  actionDispatched: z.literal(true),
  textEffect: z.literal("matched"),
  deliveryMethod: z.enum(["accessibility_value", "keyboard"]),
  noReplay: z.literal(false).optional(),
  noActionDispatched: z.literal(false).optional(),
  userYield: z.literal(false).optional(),
  guardDispatch: z.never().optional(),
});
const livePressSchema = z.object({
  pid: z.number().int().positive(),
  targetWindowID: z.number().int().positive(),
  actionDispatched: z.literal(true),
  observationID: z.string().regex(/^button-[0-9A-F-]{36}$/i),
  windowFrame: rectSchema,
  liveButtonObservation: z.string().min(1).max(128),
  deliveryMethod: z.literal("app_post_pointer"),
});
const emptySelection = z.object({ startUTF16: z.number().int().safe().nonnegative(), lengthUTF16: z.literal(0) });
const liveSheetSchema = z.object({
  saveNameIndex: z.string().regex(/^(?:0|[1-9][0-9]{0,3})$/u).refine(i => Number(i) < 2500).optional(),
  pid: z.number().int().positive(),
  observationID: z.string().min(1).max(128),
  windows: z.array(z.number().int().positive().max(0xffffffff)).min(2).max(5)
    .refine(ids => new Set(ids).size === ids.length),
}).strict();
const liveFocusSchema = z.object({
  pid: z.number().int().positive(),
  targetWindowID: z.number().int().positive(),
  observationID: z.string().min(1).max(128),
  index: z.string().regex(/^(0|[1-9]\d{0,3})$/).refine(s => Number(s) < 2500),
  role: z.enum(["AXWindow", "AXGroup", "AXButton", "AXCheckBox", "AXRadioButton", "AXSlider",
    "AXTextField", "AXTextArea", "AXComboBox", "AXPopUpButton", "AXList", "AXTable", "AXOutline",
    "AXRow", "AXCell", "AXTabGroup", "AXScrollArea", "AXWebArea", "AXLink", "AXDisclosureTriangle"]),
}).strict();
const metaSchema = z.object({
  pid: z.number().int().positive(),
  targetWindowID: z.number().int().positive(),
  observationID: z.string().min(1).max(128),
  focusedTextRange: z.unknown().optional(),
  liveFocus: z.unknown().optional(),
  liveSheet: z.unknown().optional(),
  liveDocumentEdited: z.boolean().optional(),
  liveEditor: z.object({ token: z.string().uuid(), start: z.number().int().safe().nonnegative() }).optional(),
  controls: z
    .record(
      z.string(),
      z.object({
        title: z.string().max(256),
        role: z.string(),
        disabled: z.boolean(),
        press: z.boolean(),
        toggleState: z.number().int().min(0).max(2).optional(),
        menu: z.string().min(1).max(256).optional(),
        shortcut: z.string().max(48).optional(),
        marked: z.boolean().optional(),
      }),
    )
    .optional(),
  windowFrame: rectSchema,
  elementFrames: z.record(z.string(), rectSchema).optional(),
  scrollBars: z.record(z.string(), z.object({
    vertical: z.boolean(), value: z.number().finite().min(0).max(1), thumb: rectSchema.optional(),
  })).optional(),
  visibleText: z.object({
    index: z.string(), start: z.number().int().nonnegative(), end: z.number().int().positive(), excerpt: z.string().max(1536),
  }).refine(t => t.start < t.end && t.excerpt.length <= t.end - t.start).optional(),
});
const tools = new Set([
  "get_app_state",
  "list_apps",
  "click",
  "drag",
  "type_text",
  "set_value",
  "press_key",
  "scroll",
  "perform_secondary_action",
]);

type Content = { type: string; text?: string; data?: string; mimeType?: string };
type Response = { isError?: boolean; content?: Content[]; _meta?: { memmyComputerUse?: unknown } };
type NativeOptions = {
  controls: NativeControlsService;
  workspace: string;
  employee: EmployeeLocalOwner;
  session: string;
  engine: string;
  current(): boolean;
  signal: AbortSignal;
  scale(data: string): { image: string; size: [number, number]; pictureSize?: [number, number] } | undefined;
  panelID?: number;
  workerPath?: string;
  probe?: ProbeApp;
  background?: () => boolean;
};
export interface NativeTask {
  prepare?(): void;
  expectApp?(name: string): void;
  attests?(view: View, app: string, pid: number): boolean;
  invoke(
    name: string,
    args: Record<string, unknown>,
    beforeInput?: () => Promise<boolean>,
    onObservation?: (app: string, pid: number) => void,
    clipboard?: NativeClipboard,
    dragSpeed?: SideDiveSpeed,
    fileChoice?: "probe" | "recheck",
    dragPauses?: readonly number[],
  ): Promise<Outcome>;
  dispose(): void;
}

/** A dedicated, non-persistent macOS worker shares native application leases,
 * system permissions, focus checks and observation binding with Computer Use.
 * Its only UI is the live panel. No browser/terminal/file requests are routed. */
export function nativeTask(o: NativeOptions): NativeTask {
  const turnId = randomUUID();
  const binding = o.probe ? new LiveAppBinding(o.probe, o.background ?? (() => false), o.panelID) : undefined;
  const owner = {
    ...o.employee,
    turnId,
    sessionId: o.session,
    workspaceRoot: o.workspace,
    scopeKey: o.session,
    engineId: o.engine,
  };
  mkdirSync(o.workspace, { recursive: true, mode: 0o700 });
  let disposed = false;
  const current = () => !disposed && !o.signal.aborted && o.current();
  let snapshot: Response | undefined;
  let snapshotTool: unknown;
  // Keep the alias grant on the main-process side, scoped to one exact
  // observation. Neither a model field nor a copied View can recreate it.
  let observed: { view: View; query: string; app: string; pid: number; window: number; id: string } | undefined;
  let observedQuery: string | undefined;
  let denied = false;
  let running = false;
  let invocation: { name: string; app: unknown; window: unknown; observation: unknown } | undefined;
  let barrier: (() => Promise<boolean>) | undefined;
  // Worker cancellation and the native helper have different lifetimes.
  // Only an input that passed the host barrier can outlive its worker.
  let dispatched: Promise<void> | undefined;
  let clipboard: NativeClipboard | undefined;
  let choice: { stage: "probe" | "recheck"; expected: Record<string, unknown> } | undefined;
  let withheld = false;
  const service = new DesktopToolsService({
    dataRoot: o.workspace,
    workerPath: o.workerPath,
    liveWindowControl: true,
    livePanelId: o.panelID,
    request: async (raw, ctx) => {
      if (!current() || !raw || typeof raw !== "object") throw Error("inactive");
      const r = raw as Record<string, unknown>;
      if (
        r.type !== "memmate:native-control:request" ||
        typeof r.operation !== "string" ||
        !/^computer-use-(context|catalog|call|ping|close|permissions)$/.test(r.operation)
      )
        throw Error("unsupported");
      if (
        r.operation === "computer-use-call" &&
        (typeof r.name !== "string" || !r.name.startsWith(prefix) || !tools.has(r.name.slice(prefix.length)))
      )
        throw Error("unsupported-tool");
      const call = invocation;
      if (r.operation === "computer-use-call") {
        const args = r.args as Record<string, unknown> | undefined;
        if (!call || !args || typeof args !== "object" || Array.isArray(args) || args.app !== call.app)
          throw Error("inactive");
        // The managed session may obtain a read-only recovery observation.
        // It cannot substitute a different action or observation at dispatch.
        if (r.name !== prefix + "get_app_state" && (r.name !== prefix + call.name ||
            (call.name !== "list_apps" && (!barrier || args.window_id !== call.window ||
              args.observation_id !== call.observation)))) throw Error("inactive");
      }
      try {
        // Keep the one-use generation off the model and worker wire. Add
        // it only on the private native call.
        let request = raw;
        if (choice && r.operation === "computer-use-call") {
          if (!barrier || !binding || !r.args || typeof r.args !== "object") throw Error("inactive");
          const a = r.args as Record<string, unknown>, expected = choice.expected;
          if (a.app !== expected.app || a.window_id !== expected.window_id || a.observation_id !== expected.observation_id)
            throw Error("inactive");
          if (choice.stage === "probe") {
            if (r.name !== prefix + "click" || a.element_index !== expected.element_index) throw Error("inactive");
            request = { ...r, args: { ...a, _memmate_sidedive_selection: true } };
          } else if (r.name !== prefix + "press_key" || a.key !== "cmd+c" ||
              a.duration_ms != null || a.system_shortcut != null) throw Error("inactive");
        }
        if (clipboard && r.operation === "computer-use-call" && r.name === prefix + "press_key") {
          if (!r.args || typeof r.args !== "object" || !barrier || !binding) throw Error("inactive");
          const { kind, generation, imageRegion } = clipboard;
          const args = r.args as Record<string, unknown>;
          if (imageRegion && (args.key !== "cmd+c" || args.duration_ms != null || args.system_shortcut != null))
            throw Error("inactive");
          const guard = generation != null ? { kind, generation } : imageRegion ? { kind, imageRegion } :
            choice?.stage === "recheck" ? { kind, selected: true } : { kind };
          request = { ...r, args: { ...r.args, _memmate_sidedive_transfer: guard } };
        }
        // The main process consumes this marker before any asynchronous
        // work. No flag on the request can select the live permission path.
        binding?.markCall(request, owner);
        // Pin the exact callback before permissions or the app lease can
        // suspend this invocation. A late worker cannot borrow its successor's
        // dispatch guard, refusal, observation or delivery promise.
        const before = barrier;
        const nativeCall: Promise<unknown> = o.controls.handleRuntimeRequest(
          owner,
          request,
          ctx.isCurrent,
          ctx.signal,
          true,
          before
            ? async () => {
                if (!call || call !== invocation || !current()) return false;
                const allowed = await before();
                if (call !== invocation || !current()) return false;
                withheld = !allowed;
                if (allowed) dispatched = nativeCall.then(() => {}, () => {});
                return allowed;
              }
            : undefined,
          binding,
        );
        const envelope = (await nativeCall) as { result: Response };
        if (r.operation === "computer-use-call" && call !== invocation) throw Error("inactive");
        if (r.operation === "computer-use-call" && current()) {
          snapshot = envelope.result;
          snapshotTool = r.name;
          const query = (r.args as { app?: unknown } | undefined)?.app;
          observedQuery = r.name === prefix + "get_app_state" && typeof query === "string" ? query : undefined;
          const source = snapshot?._meta?.memmyComputerUse;
          if (source && typeof source === "object" &&
              ("liveDispatchTime" in source || "liveClipboardGeneration" in source || "liveWrittenObservation" in source || "liveFocus" in source ||
               "liveSheet" in source || "liveSelection" in source || "liveFileCopy" in source)) {
            const { liveClipboardGeneration: _, liveDispatchTime: __, liveWrittenObservation: ___, liveFocus: ____,
                    liveSheet: _____, liveSelection: _proof, liveFileCopy: _copy, ...publicMeta } = source as Record<string, unknown>;
            return { ...envelope, result: { ...snapshot, _meta: { ...snapshot._meta, memmyComputerUse: publicMeta } } };
          }
        }
        return envelope;
      } catch (error) {
        if (call === invocation && error instanceof LiveAccessDeniedError) denied = true;
        throw error;
      }
    },
  });
  function decode(
    name: string,
    args: Record<string, unknown>,
    answer: { ok: boolean; error?: string; result?: Response },
  ): Outcome {
    if (withheld)
      return {
        error: true,
        yielded: true,
        receipt: { dispatch: "not_sent" },
        text: "Screen or input changed before dispatch.",
      };
    const text = (answer.error ?? (answer.result?.content ?? []).map(v => v.text ?? "").join("\n")).slice(0, 20000);
    const error = !answer.ok || answer.result?.isError === true;
    // Only trust the response to this input. A recovery read or worker text
    // cannot prove that an action reached the application.
    let receipt: Receipt | undefined;
    if (barrier && name !== "list_apps" && name !== "get_app_state" && snapshotTool === prefix + name && current()) {
      const meta = snapshot?._meta?.memmyComputerUse;
      const event = liveDispatchSchema.safeParse(meta).data;
      if (name === "type_text" && (error || snapshot?.isError)) {
        const failure = textFailure.safeParse(meta).data;
        sideDiveDiagnostic("native.text_failure", {
          ...failure, classified: !!failure, targetWindowId: typeof args.window_id === "number" ? args.window_id : undefined,
        }, o.session);
      }
      if (event && event.actionDispatched !== true && (event.noActionDispatched || event.actionDispatched === false)) {
        receipt = { dispatch: "not_sent" };
      } else if (event?.actionDispatched && !event.noActionDispatched && !event.userYield &&
          event.guardDispatch == null && !denied && !error && !snapshot?.isError &&
          (event.targetWindowID == null || event.targetWindowID === args.window_id) &&
          (event.pid == null || ((!clipboard || clipboard.targetPID === event.pid) &&
            (!binding || typeof args.app !== "string" || binding.matches(args.app, event.pid)))) &&
          (!event.liveDispatchTime || event.liveDispatchTime.action === name)) {
        receipt = { dispatch: "sent" };
        if (event.noReplay) receipt.no_replay = true;
        if (name === "set_value" || name === "type_text") {
          receipt.text_effect = "unconfirmed";
          receipt.no_replay = true;
        }
      } else {
        receipt = { dispatch: "uncertain", no_replay: true };
      }
    }
    if (barrier && name !== "list_apps" && name !== "get_app_state" && !receipt) {
      sideDiveDiagnostic("native.receipt_missing", {
        command: name, recoveryObservation: snapshotTool === prefix + "get_app_state",
        hasSnapshot: !!snapshot, authorized: !!dispatched, current: current(), error, denied,
      });
    }
    const outcome: Outcome = {
      text,
      receipt,
      error,
      denied,
      yielded:
        /MAC_FOCUS_GUARD_YIELD_BEFORE_DISPATCH|yielded to physical|paused because|user interven|input.*NOT dispatched|user is using the (?:target app|keyboard)/i.test(
          text,
        ) &&
        receipt?.dispatch !== "sent" &&
        (error || receipt?.dispatch === "not_sent"),
    };
    if (barrier && receipt?.dispatch === "sent" && !error && !denied && !snapshot?.isError && current()) {
      const meta = dispatchSchema.safeParse(snapshot?._meta?.memmyComputerUse).data;
      if (meta && meta.liveDispatchTime.action === name &&
          (meta.targetWindowID == null || args.window_id == null || meta.targetWindowID === args.window_id) &&
          (meta.pid == null || ((!clipboard || clipboard.targetPID === meta.pid) &&
            (!binding || typeof args.app !== "string" || binding.matches(args.app, meta.pid))))) {
        const { startUs, issuedUs, source } = meta.liveDispatchTime;
        outcome.liveDispatchTime = { startUs, issuedUs, source };
      }
    }
    if (
      name === "click" &&
      args.element_index != null &&
      binding &&
      typeof args.app === "string" &&
      receipt?.dispatch === "sent" &&
      !error &&
      !denied &&
      !snapshot?.isError &&
      current()
    ) {
      const press = livePressSchema.safeParse(snapshot?._meta?.memmyComputerUse).data;
      if (
        press &&
        press.liveButtonObservation === args.observation_id &&
        press.targetWindowID === args.window_id &&
        binding.matches(args.app, press.pid)
      ) {
        outcome.liveButton = press.observationID;
        return outcome;
      }
    }
    if (clipboard && name === "press_key" && receipt?.dispatch === "sent" && !error && !denied &&
        current() && !snapshot?.isError && binding && typeof args.app === "string") {
      const verified = clipboardSchema.safeParse(snapshot?._meta?.memmyComputerUse).data;
      if (verified && verified.targetWindowID === args.window_id && verified.pid === clipboard.targetPID &&
          (!choice || (choice.stage === "recheck" &&
            !receipt.no_replay && fileCopySchema.safeParse(snapshot?._meta?.memmyComputerUse).success)) &&
          binding.matches(args.app, verified.pid))
        outcome.liveClipboardGeneration = verified.liveClipboardGeneration;
    }
    const meta = metaSchema.safeParse(snapshot?._meta?.memmyComputerUse).data;
    if (!meta || snapshot?.isError || !current() || denied || error || name === "list_apps") return outcome;
    const observed = snapshot?.content
      ?.filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("\n");
    if (!observed || typeof args.app !== "string") return outcome;
    if (binding && !binding.matches(args.app, meta.pid))
      return { ...outcome, error: true, denied: true, text: "App instance changed" };
    if (binding && barrier && !withheld && !clipboard && !outcome.yielded &&
        (name === "set_value" || name === "type_text") &&
        receipt?.dispatch === "sent" &&
        meta.targetWindowID === args.window_id && meta.observationID !== args.observation_id) {
      const proof = liveWriteSchema.safeParse(snapshot?._meta?.memmyComputerUse).data;
      if (proof && proof.liveWrittenObservation === args.observation_id &&
          (name === "set_value") === (proof.deliveryMethod === "accessibility_value")) {
        receipt.text_effect = "matched";
        delete receipt.no_replay;
        outcome.liveWritten = true;
      }
    }
    if (choice?.stage === "probe" && binding && barrier && !withheld && name === "click" &&
        !clipboard && !outcome.yielded && receipt?.dispatch === "sent" && !receipt.no_replay &&
        meta.targetWindowID === args.window_id && meta.observationID !== args.observation_id) {
      const proof = selectionSchema.safeParse(snapshot?._meta?.memmyComputerUse).data?.liveSelection;
      if (proof && proof.source === args.observation_id && proof.from === args.element_index &&
          proof.observed === meta.observationID && meta.controls?.[proof.index] && meta.elementFrames?.[proof.index])
        outcome.liveSelection = proof;
    }
    // An optional, malformed or stale hint must not invalidate an otherwise usable view.
    const freshHints = binding && !outcome.yielded && !clipboard &&
      (args.window_id == null || args.window_id === meta.targetWindowID) &&
      args.observation_id !== meta.observationID &&
      (name === "get_app_state" || (barrier && receipt?.dispatch === "sent" && args.window_id === meta.targetWindowID &&
        typeof args.observation_id === "string"));
    const focus = freshHints ? liveFocusSchema.safeParse(meta.liveFocus).data : undefined;
    const sheet = freshHints ? liveSheetSchema.safeParse(meta.liveSheet).data : undefined;
    const liveSheet = sheet && sheet.pid === meta.pid && sheet.observationID === meta.observationID &&
      sheet.windows[0] === meta.targetWindowID ? sheet.windows : undefined;
    const liveFocus = focus && focus.pid === meta.pid && focus.targetWindowID === meta.targetWindowID &&
      focus.observationID === meta.observationID && meta.controls?.[focus.index]?.role === focus.role &&
      meta.elementFrames?.[focus.index] ? { app: args.app, ...focus } : undefined;
    const png = snapshot?.content?.find((b) => b.type === "image" && b.mimeType === "image/png")?.data;
    let resized = png ? o.scale(png) : undefined;
    let image: string | undefined;
    outcome.view = {
      app: args.app,
      window: meta.targetWindowID,
      pid: meta.pid,
      rect: meta.windowFrame,
      observation: meta.observationID,
      ...(liveFocus ? { liveFocus } : {}),
      ...(liveSheet ? { liveSheet } : {}),
      ...(liveSheet?.length === 2 && liveFocus && liveFocus.role === "AXTextField" &&
          sheet?.saveNameIndex === liveFocus.index && meta.controls?.[liveFocus.index]?.disabled === false
        ? { saveNameIndex: liveFocus.index } : {}),
      ...(meta.liveEditor && binding ? {
        liveEditor: meta.liveEditor, liveDocumentEdited: meta.liveDocumentEdited,
      } : {}),
      ...(binding && meta.focusedTextRange != null && !emptySelection.safeParse(meta.focusedTextRange).success
        ? { unsafePasteSelection: true as const } : {}),
      elements: meta.elementFrames ?? {},
      controls: meta.controls,
      scrollBars: meta.scrollBars,
      visibleText: meta.visibleText,
      // Preserve both coordinate spaces immediately. Encode a fallback at
      // most once and release the bitmap on first read or stream replacement.
      get image() {
        if (resized) {
          image = resized.image;
          resized = undefined;
        }
        return image;
      },
      set image(value) {
        resized = undefined;
        image = value;
      },
      imageSize: resized?.size ?? [0, 0],
      pictureSize: resized?.pictureSize,
      text: observed.slice(0, 30000),
      receipt,
    };
    return outcome;
  }
  return {
    prepare() {
      if (current()) service.prepareLiveWorker({ owner, isCurrent: current, signal: o.signal, emit: () => {} });
    },
    expectApp(name) {
      if (!current() || !binding) return;
      binding.expect(name);
      void o.controls.prepareLiveResolution(owner, current, binding).catch(() => undefined);
    },
    attests(view, app, pid) {
      return !!observed && current() && observed.view === view && observed.query === view.app &&
        observed.app === app && observed.pid === pid && view.pid === pid &&
        observed.window === view.window && observed.id === view.observation &&
        !!binding?.pinned(view.app, app, pid);
    },
    async invoke(name, args, beforeInput, onObservation, transfer, dragSpeed, fileChoice, dragPauses) {
      if (!current() || running || !tools.has(name)) throw Error("inactive");
      if (dragPauses && (name !== "drag" || !beforeInput || !binding || !dragSpeed)) throw Error("inactive");
      if (transfer && (!binding || name !== "press_key" || !beforeInput)) throw Error("inactive");
      if (transfer?.imageRegion != null && (transfer.imageRegion !== true || transfer.kind !== "image" ||
          transfer.generation != null || args.key !== "cmd+c" || args.duration_ms != null || args.system_shortcut != null))
        throw Error("inactive");
      if (fileChoice && (!beforeInput || !binding || !args.observation_id || !args.window_id ||
          (fileChoice === "probe"
            ? name !== "click" || !args.element_index || transfer
            : fileChoice !== "recheck" || name !== "press_key" || args.key !== "cmd+c" ||
              args.duration_ms != null || args.system_shortcut != null || transfer?.kind !== "file" ||
              transfer.generation != null || transfer.imageRegion != null))) throw Error("inactive");
      observed = observedQuery = undefined;
      let grant: { query: string; app: string; pid: number } | undefined;
      if (binding && name === "get_app_state" && typeof args.app === "string") {
        const query = args.app;
        binding.expect(query);
        binding.onObservation = (app, pid) => {
          if (binding.pinned(query, app, pid)) grant = { query, app, pid };
          onObservation?.(app, pid);
        };
        // Once the worker is ready, its context also triggers this lookup.
        // Binding deduplicates in-flight requests from the two paths.
        void o.controls.prepareLiveResolution(owner, current, binding).catch(() => undefined);
      }
      running = true;
      invocation = { name, app: args.app, window: args.window_id, observation: args.observation_id };
      if (binding && name === "drag" && beforeInput) {
        binding.dragSpeed = dragSpeed;
        binding.dragPauses = dragPauses?.slice();
      }
      barrier = beforeInput;
      clipboard = transfer;
      choice = fileChoice && { stage: fileChoice, expected: { ...args } };
      withheld = false;
      snapshot = undefined;
      snapshotTool = undefined;
      denied = false;
      try {
        const answer = (await service.handleRequest(
          {
            type: "memmate:desktop-tools:request",
            requestId: randomUUID(),
            operation: "call",
            name: prefix + name,
            args,
          },
          {
            owner,
            isCurrent: current,
            signal: o.signal,
            emit: (event) => {
              if ((event as { type?: string })?.type === "memmate:desktop-tools:stop-turn") denied = true;
            },
          },
        )) as { ok: boolean; error?: string; result?: Response };
        o.signal.throwIfAborted();
        const result = decode(name, args, answer);
        const view = result.view;
        if (grant && grant.query === observedQuery && view?.observation && view.app === grant.query &&
            view.pid === grant.pid && !result.error && !result.denied && !result.yielded &&
            (args.window_id == null || args.window_id === view.window))
          observed = { ...grant, view, window: view.window, id: view.observation };
        return result;
      } finally {
        // dispose() immediately rejects the worker call. Keep the session's
        // write ticket until the authorized native call also finishes. The
        // retired response cannot publish any content into the next task.
        if (dispatched) {
          await dispatched;
          dispatched = undefined;
        }
        if (binding) {
          binding.onObservation = undefined;
          binding.dragSpeed = undefined;
          binding.dragPauses = undefined;
        }
        running = false;
        invocation = undefined;
        snapshot = undefined;
        barrier = undefined;
        clipboard = undefined;
        choice = undefined;
      }
    },
    dispose() {
      disposed = true;
      observed = undefined;
      snapshot = undefined;
      service.dispose();
    },
  };
}
