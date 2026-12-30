import { installedApplication } from "./display-application.js";
import { parseSideDiveApp } from "../native-controls/native-app-resolution.js";
import { panelWindowId } from "./binding.js";
import { receiverSchema, dispatchSchema, type DesktopInput, type Receiver } from "./display-input.js";
import { liveHelperEnvironment } from "./helper-environment.js";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { PictureReader, VideoTrack } from "./video.js";
import { sameFrame, sameWindow, type Frame } from "./contract.js";
import type { DesktopFrame } from "./desktop-picture.js";
import { sideDiveDiagnostic, sideDiveErrorFields } from "./diagnostics.js";
import { devSideDiveRecordingRoot, type DevRecordingStart, type DevRecordingStop } from "./dev-recording.js";
import type { MarkOwner, MarkSurface } from "./finished-marks.js";
import {
  followsInput,
  hasInputBoundary,
  inputStatus,
  inputBoundaryFields,
  inputNoticeSchema,
  validInputBoundary,
  type InputBoundary,
  type InputKind,
  type InputNotice,
} from "./input-boundary.js";

export const rectSchema = z.tuple([
  z.number().finite(),
  z.number().finite(),
  z.number().positive(),
  z.number().positive(),
]);
const frameFields = {
  pid: z.number().int().positive(),
  window: z.number().int().positive(),
  generation: z.number().int().optional(),
  revision: z.number().int().positive().optional(),
  capturedAt: z.number().finite().optional(),
  displayTime: z.number().finite().optional(),
  retiredCaptureTime: z.number().int().safe().positive().optional(),
  captureTime: z.number().int().safe().positive().optional(),
  ...inputBoundaryFields,
};
const frameNoticeSchema = z.object({
  ...frameFields,
  revision: z.number().int().safe().positive(),
  invalidated: z.boolean().optional(),
}).refine(validInputBoundary);
const surfacesSchema = z.object({
  ok: z.literal(true),
  surfaces: z.array(z.object({
    pid: frameFields.pid,
    window: frameFields.window,
    launch: z.number().positive().finite(),
    rect: rectSchema,
    visible: z.array(rectSchema).max(64),
    maximumFramesPerSecond: z.number().int().safe().nonnegative().optional().catch(undefined),
  })).max(12),
});
const inspectionRefusal = z.object({
  ok: z.literal(false),
  reason: z.enum(["no_more_detail", "inspection_pending", "stale_context", "capture_failed"]),
});
export type Inspection = { frame: Frame } | Pick<z.infer<typeof inspectionRefusal>, "reason">;
const frameSchema = z.object({
  inspection: z.literal(true).optional(),
  inspectionSize: z.tuple([z.number().int().positive(), z.number().int().positive()]).optional(),
  ...frameFields,
  rect: rectSchema,
  time: z.number().finite(),
  pictureSize: z.tuple([z.number().int().positive(), z.number().int().positive()]).optional(),
  jpeg: z
    .string()
    .max(2700000)
    .regex(/^[A-Za-z0-9+/]+=*$/)
    .optional(),
}).refine(validInputBoundary);
const probeSchema = z.object({
  name: z.string().max(256).optional(),
  accessibility: z.boolean(),
  capture: z.boolean(),
  pid: z.number().int().positive().optional(),
  executable: z.string().max(4096).optional(),
  launch: z.number().finite().optional(),
});
const normalizedCoordinate = z.number().finite().min(0).lt(1);
const lineCoordinate = z.number().finite().min(0).max(1);
// Only the requested names leave the observer. No new title or command
// from the native reply is allowed to become planner context.
const shortcutReply = z.object({ ok: z.literal(true), hints: z.array(z.object({
  index: z.number().int().nonnegative().safe(),
  key: z.string().regex(/^cmd\+(?:ctrl\+)?(?:option\+)?(?:shift\+)?[a-z0-9]$/u),
}).strict()) });
export type ShortcutHint = readonly [title: string, key: string];
export function shortcutHints(titles: readonly string[], result: unknown) {
  const hints = shortcutReply.safeParse(result).data?.hints;
  if (!hints?.length || new Set(hints.map(h => h.index)).size !== hints.length ||
      new Set(hints.map(h => h.key)).size !== hints.length || hints.some(h => !titles[h.index])) return;
  return hints.map(({ index, key }): ShortcutHint => [titles[index], key]);
}
const textRegion = z.object({
  text: z.string().min(1),
  box: z.tuple([lineCoordinate, lineCoordinate, lineCoordinate, lineCoordinate]),
});
const desktopReading = z.object({
  ok: z.literal(true),
  lines: z.array(textRegion.extend({ runs: z.array(textRegion).min(2).optional() })),
});
export type VisibleLine = z.infer<typeof desktopReading>["lines"][number];
const desktopFrameSchema = z.object({
  topology: z.number().int().safe().positive().optional(),
  controlHints: z.array(z.object({
    kind: z.enum(["editor", "toggle", "button"]), bounds: rectSchema,
  }).strict()).max(64).optional().catch(undefined),
  keyboardFocus: z.object({
    kind: z.enum(["editor", "control", "other"]), bounds: rectSchema, windowOnly: z.literal(true).optional(),
  }).strict().optional().catch(undefined),
  titleCenters: z.array(z.tuple([normalizedCoordinate, normalizedCoordinate])).max(24).optional().catch(undefined),
  inspection: z.boolean().optional(),
  launcherItems: z.array(z.object({
    name: z.string().trim().min(1).max(256), x: z.number().finite(), y: z.number().finite(),
  })).max(64).optional().catch(undefined),
  ...inputBoundaryFields,
  ok: z.literal(true),
  activeDisplayID: z.number().int().safe().positive(),
  cursorDisplayID: z.number().int().safe().positive().optional(),
  generation: z.number().int().safe().nonnegative(),
  revision: z.number().int().safe().positive(),
  captureTime: z.number().finite().positive(),
  displays: z.array(z.object({
    displayID: z.number().int().safe().positive(),
    bounds: rectSchema,
    size: z.tuple([z.number().int().safe().positive(), z.number().int().safe().positive()]),
    jpeg: z.string().max(2700000).regex(/^[A-Za-z0-9+/]+=*$/).optional(),
    captureTime: z.number().finite().positive().optional(),
  })).min(1),
});
const desktopFrameFailure = z.object({
  ok: z.literal(false),
  reason: z.enum([
    "screen_recording_denied", "no_console_session", "screen_locked", "not_on_console", "display_unavailable",
    "display_not_shareable", "capture_parent_missing", "capture_host_missing", "capture_start_failed", "capture_busy", "capture_stream_pending",
    "capture_stream_failed", "capture_generation_changed", "capture_frame_pending", "capture_frame_stale",
    "capture_encoding_failed",
  ]).optional(),
  nativeCode: z.number().int().safe().optional(),
});
const diagnosedRequests = new Set(["desktopTarget", "desktopInput", "desktopFrame", "watch", "refresh", "snapshot", "probe", "referenceWindow", "inspect", "locate"]);
const recordingOperations = new Set(["developerRecordingStart", "developerRecordingStop"]);
const cancelledInputReceiptMs = 500;
const recordingStartReply = z.object({
  ok: z.literal(true),
  displayCount: z.number().int().safe().positive(),
});
const recordingStopReply = z.object({
  ok: z.literal(true),
  displayCount: z.number().int().safe().nonnegative(),
  clipCount: z.number().int().safe().nonnegative(),
});
const recordingFailure = z.object({
  ok: z.literal(false),
  reason: z.enum([
    "disabled", "invalid_session", "busy", "session_not_found", "screen_recording_denied", "no_console_session",
    "screen_locked", "not_on_console", "no_displays", "filesystem", "capture_setup", "capture_failed", "stopped",
  ]).optional().catch(undefined),
});
function recordingFailureReply(reply: unknown) {
  const failure = recordingFailure.safeParse(reply).data;
  return {
    ok: false as const,
    reason: failure?.reason ?? (failure ? "native_failure" : reply == null ? "helper_no_reply" : "invalid_reply"),
  };
}
export type Probe = z.infer<typeof probeSchema>;
export type WatchEvent = "frame" | InputKind | "stop" | "locked" | "displays" | "work-area" | "lost" | "active" | "recording-interrupted";
export interface Target {
  app: string;
  name: string;
  pid: number;
}
const referenceWindowSchema = z.object({
  ok: z.literal(true),
  app: z.string().min(1),
  pid: frameFields.pid,
  window: frameFields.window,
  launch: z.number().finite().positive(),
});
export type FrameNotice = Pick<Frame,
  "pid" | "window" | "generation" | "revision" | "capturedAt" | "captureTime" | "retiredCaptureTime" | "displayTime"
> & InputBoundary & { invalidated?: boolean };
export type ReviewPhase = "continued" | "elapsed" | "cancelled";
export type ReviewPoint = { x: number; y: number; ms: number; action: string };
export interface ScreenFeed {
  readonly streaming?: boolean;
  readonly screenRecordingDenied?: boolean;
  readonly change?: FrameNotice;
  input?: InputNotice;
  confirm?(frame: Frame, point: ReviewPoint, signal: AbortSignal): Promise<ReviewPhase>;
  target?: Target;
  active(onClock?: (time: number) => void): Promise<Target | undefined>;
  probe?(app: string): Promise<Probe | undefined>;
  referenceWindow?(pid: number): Promise<z.infer<typeof referenceWindowSchema> | undefined>;
  watch(pid: number, window: number): Promise<Frame | undefined>;
  sample(image?: boolean, after?: number): Promise<Frame | undefined>;
  sampleStream?(): Promise<Frame | undefined>;
  desktopFrame?(displayID?: number, signal?: AbortSignal, trace?: string, inspect?: boolean, expectedTitle?: string, afterMs?: number): Promise<DesktopFrame | undefined>;
  desktopShortcuts?(generation: number, revision: number, titles: readonly string[], signal: AbortSignal): Promise<readonly ShortcutHint[] | undefined>;
  desktopRead?(generation: number, revision: number, detail?: true): Promise<readonly VisibleLine[] | undefined>;
  desktopRetain?(generation: number): void;
  desktopStop?(): void;
  inspect?(source: Frame, signal: AbortSignal): Promise<Inspection>;
  locate?(pid: number, window: number): Promise<Frame | undefined>;
  clear(): void;
}

export type ModelPointer = { x: number; y: number; displayID: number; phase: "move" | "down" | "drag" | "up" };
export class WindowWatch implements ScreenFeed {
  appTrace?: (stage: string, reason: string, metrics: Record<string, number>) => void;
  private directoryStats(value: unknown) {
    const result: Record<string, number> = {};
    if (value && typeof value === "object") {
      for (const key of ["complete", "entries", "apps", "reused", "parsed", "changed", "removed", "scanMs", "matchUs", "verifyUs",
        "launchMs", "foregroundMs", "launched", "foreground"]) {
        const n = (value as Record<string, unknown>)[key];
        if (typeof n === "number" && Number.isSafeInteger(n) && n >= 0) result[key] = n;
      }
    }
    return result;
  }
  modelPointer?: (sample: ModelPointer) => void;
  private readonly gestures = new Map<number, number>();
  private readonly inputProgress = new Map<number, (units: number) => void>();
  target?: Target;
  input?: InputNotice;
  private child?: ChildProcessWithoutNullStreams;
  private counter = 0;
  change?: FrameNotice;
  private firstPicture?: (notice?: FrameNotice) => void;
  private serial = 0;
  private buffer = "";
  private requests = new Map<number, (data: unknown) => void>();
  private readonly readers = new Set<number>();
  private disposed = false;
  private video?: VideoTrack;
  private captureFailure?: { reason: string; at: number };
  get screenRecordingDenied() { return this.captureFailure?.reason === "screen_recording_denied"; }
  get captureUnavailable() {
    const reason = this.captureFailure?.reason;
    // Waiting for a new frame while switching displays is normal.
    return !!reason && !["capture_busy", "capture_generation_changed", "capture_stream_pending",
      "capture_frame_pending"].includes(reason);
  }
  private readonly recordingRoot = devSideDiveRecordingRoot();
  get devRecordingEnabled() { return this.recordingRoot !== undefined; }
  get streaming() { return this.video?.active === true; }

  constructor(
    private binary: string,
    private event: (name: WatchEvent, notice?: InputNotice) => void,
    private hostWindow?: () => string | undefined,
    private readonly allDisplays = false,
    private readonly canvasWindows?: () => number[],
  ) {}
  start() {
    if (this.child || this.disposed) return;
    const child = spawn(this.binary, ["side-dive-watch"], {
      stdio: ["pipe", "pipe", "pipe", "pipe"],
      env: {
        ...liveHelperEnvironment(), MEMMATE_SIDE_DIVE_VIDEO: "1",
        ...(this.allDisplays && { MEMMATE_SIDE_DIVE_ALL_DISPLAYS: "1" }),
        ...(this.recordingRoot && { MEMMATE_DEV_SIDE_DIVE_RECORDINGS: this.recordingRoot }),
      },
    });
    this.child = child;
    child.once("spawn", () => sideDiveDiagnostic("capture.helper_started", {
      helperPid: child.pid,
    }));
    const channel = child.stdio?.[3];
    if (channel) {
      const video = (this.video = new VideoTrack());
      const reader = new PictureReader(data => frameSchema.safeParse(data).data, picture => video.receive(picture));
      const offline = () => {
        if (this.video === video) {
          video.bind();
          this.video = undefined;
        }
      };
      channel.on("data", (chunk: Buffer) => {
        if (this.child === child && this.video === video && !reader.push(chunk)) this.lost(child);
      });
      channel.once("end", offline);
      channel.once("error", offline);
    }
    child.stdout.setEncoding("utf8");
    child.stderr.resume();
    child.stdin.on("error", () => this.lost(child));
    child.once("exit", (exitCode, signal) => {
      sideDiveDiagnostic("capture.helper_exit", { helperPid: child.pid, exitCode, signal, disposed: this.disposed });
      this.lost(child);
    });
    child.once("error", error => {
      sideDiveDiagnostic("capture.helper_error", { helperPid: child.pid, ...sideDiveErrorFields(error) });
      this.lost(child);
    });
    child.stdout.on("data", (chunk) => {
      if (this.child !== child) return;
      this.buffer += chunk;
      if (this.buffer.length > 3000000) {
        this.lost(child);
        return;
      }
      for (let i = this.buffer.indexOf("\n"); i >= 0; i = this.buffer.indexOf("\n")) {
        const data = this.buffer.slice(0, i);
        this.buffer = this.buffer.slice(i + 1);
        let message;
        try {
          message = JSON.parse(data);
        } catch {
          continue;
        }
        if (message?.id) this.requests.get(message.id)?.(message);
        else if (message?.kind === "appLaunch") {
          const stats = this.directoryStats(message.metrics);
          this.appTrace?.("app_launch", stats.foreground ? "confirmed" : "unconfirmed", stats);
        }
        else if (message?.kind === "appDirectory" && (message.phase === "warm" || message.phase === "waiting")) {
          const stats = this.directoryStats(message.metrics);
          this.appTrace?.("app_directory", message.phase, stats);
          sideDiveDiagnostic("desktop.app_directory", { phase: message.phase, ...stats });
        }
        else if (message?.kind === "desktopReadingPrepared" && Number.isSafeInteger(message.elapsedMs))
          sideDiveDiagnostic("capture.reading_prepared", { prepared: message.ok === true, elapsedMs: message.elapsedMs });
        else if (message?.kind === "desktopProgress") this.inputProgress.get(message.ref)?.(message.units);
        else if (message?.kind === "modelPointer") {
          if (Number.isInteger(message.displayID) && this.gestures.get(message.ref) === message.displayID &&
              Number.isFinite(message.x) && Number.isFinite(message.y) &&
              ["move", "down", "drag", "up"].includes(message.phase)) {
            this.modelPointer?.(message);
          }
        } else if (message?.kind === "developerRecordingInterrupted" && this.devRecordingEnabled) {
          const reason = z.enum(["display_topology_changed", "screen_unavailable", "capture_failed"]).safeParse(message.reason);
          if (reason.success) {
            sideDiveDiagnostic("dev_recording.interrupted", { reason: reason.data });
            this.event("recording-interrupted");
          }
        } else if (message?.kind === "frame") {
          const frame = frameNoticeSchema.safeParse(message);
          if (!frame.success) return this.lost(child);
          this.change = { ...frame.data, invalidated: frame.data.invalidated === true };
          if (frame.data.invalidated) this.video?.bind();
          this.firstPicture?.(this.change);
          this.event("frame");
        } else if (message?.kind === "key" || message?.kind === "motion" || message?.kind === "input") {
          const notice = inputNoticeSchema.safeParse(message);
          if (!notice.success || !followsInput(this.input, notice.data)) return this.lost(child);
          this.input = notice.data;
          if (notice.data.inputRevision == null) this.event(notice.data.kind);
          else this.event(notice.data.kind, notice.data);
        } else if (
          message?.kind === "active" &&
          typeof message.app === "string" &&
          typeof message.name === "string"
        ) {
          if (
            message.app &&
            !/^cn\.memtensor\.memmy(?:\.|$)/i.test(message.app) &&
            message.pid !== process.pid
          ) {
            const changed = this.target?.pid !== message.pid || this.target?.app !== message.app;
            this.target = { app: message.app, name: message.name, pid: message.pid };
            if (changed) this.event("active");
          }
        } else if (message?.kind === "work-area") {
          this.event("work-area");
        } else if (["stop", "locked", "displays"].includes(message?.kind)) {
          sideDiveDiagnostic("capture.system_event", { event: message.kind });
          if (message.kind === "locked") {
            this.input = undefined;
            this.change = undefined;
          }
          if (message.kind !== "stop") {
            this.retireWatch();
            this.video?.bind();
          }
          this.event(message.kind);
        }
      }
    });
  }
  private lost(child: ChildProcessWithoutNullStreams) {
    if (child !== this.child) return;
    this.child = undefined;
    this.captureFailure = undefined;
    this.retireWatch();
    this.video?.bind();
    this.video = undefined;
    child.kill();
    this.buffer = "";
    for (const finish of this.requests.values()) finish(undefined);
    this.target = undefined;
    this.input = undefined;
    this.change = undefined;
    if (!this.disposed) this.event("lost");
  }
  private request(op: string, extra = {}, duration = 1500, signal?: AbortSignal, trace?: string): Promise<unknown> {
    if (signal?.aborted) return Promise.resolve(undefined);
    const recording = recordingOperations.has(op);
    if (!this.child || this.disposed) return Promise.resolve(undefined);
    // Recognition can hold a published picture for 18 seconds. It must
    // never consume the slots used to capture, resolve or release input.
    const reading = op === "desktopRead";
    const foreground = this.requests.size - this.readers.size;
    if ((reading ? this.readers.size : foreground) >= 12 && !recording && op !== "desktopCancel") {
      sideDiveDiagnostic("capture.ipc_full", { op, foreground, readers: this.readers.size }, trace);
      return Promise.resolve(undefined);
    }
    const diagnosed = recording || diagnosedRequests.has(op);
    const child = this.child;
    return new Promise((resolve) => {
      const id = ++this.counter;
      if (op === "desktopInput" && "displayID" in extra && typeof extra.displayID === "number")
        this.gestures.set(id, extra.displayID);
      const cancel = () => {
        if (!this.requests.has(id)) return;
        if (diagnosed) sideDiveDiagnostic("capture.ipc_end", {
          op, helperPid: child.pid, ipcId: id, reason: signal?.aborted ? "aborted" : "timeout", timeoutMs: duration,
        }, trace);
        if (op === "desktopInput" && this.child === child) {
          if (signal?.aborted) {
            // A cancel acknowledgement only confirms receipt of the request.
            // Keep the input ticket until the helper releases its gesture and
            // reports the original id. Ignore any progress in the meantime.
            this.inputProgress.delete(id);
            this.gestures.delete(id);
            clearTimeout(timer);
            timer = setTimeout(() => finish(undefined), cancelledInputReceiptMs);
          } else finish(undefined);
          void this.request("desktopCancel", { ref: id }, cancelledInputReceiptMs);
          return;
        }
        finish(undefined);
        if (op === "confirm" && this.child === child) void this.request("cancelConfirmation", { ref: id });
        if (op === "inspect" && this.child === child) void this.request("cancelInspection", { ref: id });
      };
      let timer = setTimeout(cancel, duration);
      if (op === "desktopInput" && "action" in extra && extra.action === "type" &&
          "text" in extra && typeof extra.text === "string") {
        const size = extra.text.length;
        let completed = 0;
        this.inputProgress.set(id, units => {
          if (!Number.isSafeInteger(units) || units <= completed || units > size) return;
          completed = units;
          timer.refresh();
        });
      }
      const finish = (v: unknown) => {
        clearTimeout(timer);
        this.inputProgress.delete(id);
        signal?.removeEventListener("abort", cancel);
        this.requests.delete(id);
        this.readers.delete(id);
        this.gestures.delete(id);
        resolve(v);
      };
      this.requests.set(id, finish);
      if (reading) this.readers.add(id);
      signal?.addEventListener("abort", cancel, { once: true });
      child.stdin.write(JSON.stringify({ id, op, ...extra }) + "\n", (error) => {
        if (error) {
          if (diagnosed) sideDiveDiagnostic("capture.ipc_write_failed", {
            op, helperPid: child.pid, ipcId: id, ...sideDiveErrorFields(error),
          }, trace);
          finish(undefined);
        }
      });
    });
  }
  async startDevRecording(sessionID: string): Promise<DevRecordingStart> {
    if (!this.devRecordingEnabled) return { ok: false, reason: "disabled" };
    const reply = await this.request("developerRecordingStart", { sessionID }, 15000, undefined, sessionID);
    return recordingStartReply.safeParse(reply).data ?? recordingFailureReply(reply);
  }
  async stopDevRecording(sessionID: string): Promise<DevRecordingStop> {
    if (!this.devRecordingEnabled) return { ok: false, reason: "disabled" };
    const reply = await this.request("developerRecordingStop", { sessionID }, 25000, undefined, sessionID);
    return recordingStopReply.safeParse(reply).data ?? recordingFailureReply(reply);
  }
  async confirm(frame: Frame, point: ReviewPoint, signal: AbortSignal): Promise<ReviewPhase> {
    const { pid, window, generation, revision, captureTime } = frame;
    const result = await this.request(
      "confirm",
      { pid, window, generation, revision, captureTime, ...point },
      point.ms + 1500,
      signal,
    );
    const phase = z.object({ phase: z.enum(["elapsed", "continued", "cancelled"]) }).safeParse(result).data?.phase;
    return signal.aborted ? "cancelled" : (phase ?? "cancelled");
  }
  async permissions() {
    const result = await this.request("permissions", {}, 3500);
    return z.object({
      accessibility: z.boolean(), screenRecording: z.boolean(),
      allApplications: z.boolean().optional(), postEventAccess: z.boolean(),
    }).safeParse(result).data;
  }
  async probe(app: string) {
    const result = probeSchema.safeParse(await this.request("probe", { app })).data;
    sideDiveDiagnostic("capture.probe", { targetPid: result?.pid,
      replied: result != null, accessibility: result?.accessibility, screenRecording: result?.capture });
    return result;
  }
  async active(onClock?: (time: number) => void) {
    const reply = await this.request("active");
    const clock = z.object({ time: z.number().finite().nonnegative() }).safeParse(reply);
    if (clock.success) onClock?.(clock.data.time);
    return this.target;
  }
  async referenceWindow(pid: number) {
    return referenceWindowSchema.safeParse(await this.request("referenceWindow", { pid })).data;
  }
  async desktopFrame(displayID?: number, signal?: AbortSignal, trace?: string, inspect = false,
    expectedTitle?: string, afterMs?: number): Promise<DesktopFrame | undefined> {
    const source = this.hostWindow?.();
    const hostWindow = source && panelWindowId(source);
    const canvasWindows = this.canvasWindows?.();
    if (source != null && !hostWindow) {
      this.captureFailure = undefined;
      sideDiveDiagnostic("capture.desktop_missing", { reason: "capture_host_missing" }, trace);
      return;
    }
    const reply = await this.request("desktopFrame", {
      ...(canvasWindows && { canvasWindows }),
      ...(hostWindow ? { hostWindow } : {}), ...(afterMs == null ? {} : { afterMs }),
      ...(displayID === undefined ? {} : { displayID }), ...(inspect ? { inspect: true } : {}),
      ...(inspect && expectedTitle ? { expectedTitle } : {}),
    }, inspect && expectedTitle ? 3600 : 2000, signal, trace);
    // Discard samples produced under a previous window exclusion filter.
    if (source !== this.hostWindow?.() || !isDeepStrictEqual(canvasWindows, this.canvasWindows?.())) {
      this.captureFailure = undefined;
      return;
    }
    const frame = desktopFrameSchema.safeParse(reply).data;
    if (frame) {
      this.captureFailure = undefined;
    } else {
      const failure = desktopFrameFailure.safeParse(reply).data;
      const reason = failure?.reason ?? (failure ? "capture_refused" : reply == null ? "helper_no_reply" : "invalid_reply");
      const now = performance.now();
      if (this.captureFailure?.reason !== reason || now - this.captureFailure.at > 2000) {
        this.captureFailure = { reason, at: now };
        sideDiveDiagnostic("capture.desktop_missing", { reason, nativeCode: failure?.nativeCode, displayID,
          helperPid: this.child?.pid, aborted: signal?.aborted }, trace);
      }
    }
    return frame && hostWindow ? { ...frame, hostWindowIncluded: true } : frame;
  }
  async desktopEditor(frame: Pick<DesktopInput, "generation" | "revision" | "inputRevision">,
    signal: AbortSignal, trace: string, authorized?: Receiver, compareEditor?: string) {
    const owner = authorized && { app: authorized.app, pid: authorized.pid, executable: authorized.executable, launch: authorized.launch };
    const raw = await this.request("desktopEditor", { ...frame, ...owner, compareEditor }, 700, signal, trace);
    return receiverSchema.safeParse(raw).data;
  }
  // The native hit test and dispatch both bind to the original picture,
  // display generation and physical input serial. Here we also see newer
  // HID notifications that arrived while resolving the receiver.
  currentDesktopInput(revision: number) {
    if (this.disposed || !this.child) return false;
    const notice = this.input;
    return !notice || (notice.inputRevision != null && (notice.inputRevision < revision ||
      (notice.inputRevision === revision && notice.keysDown === false && notice.buttonsDown === false)));
  }
  async desktopTarget(input: DesktopInput, signal: AbortSignal, trace: string):
      Promise<Receiver | { ok: false; reason: string } | undefined> {
    const started = performance.now();
    let stats: Record<string, number> = {};
    const selected = input.action === "open_app" ? await installedApplication(async name => {
      // The only consequence of missing this deadline is a failed read.
      // The watch never receives a launch request from an expired lookup.
      const result = await this.request("resolveApplication", { name }, 500, signal, trace);
      stats = this.directoryStats((result as { metrics?: unknown } | undefined)?.metrics);
      return parseSideDiveApp(result);
    }, input.name, signal) : undefined;
    if (selected) {
      const lookupMs = Math.round(performance.now() - started);
      const reason = signal.aborted ? "cancelled" : selected.ok ? "resolved" :
        selected.reason === "application_unavailable" && lookupMs >= 500 ? "timeout" : selected.reason;
      this.appTrace?.("app_lookup", reason, { ...stats, lookupMs });
      sideDiveDiagnostic("desktop.app_lookup", { ...stats, lookupMs, reason }, trace);
    }
    if (signal.aborted) return;
    if (selected && !selected.ok) {
      sideDiveDiagnostic("desktop.target_refused", { reason: selected.reason, command: input.action }, trace);
      return selected;
    }
    if (selected && !this.currentDesktopInput(input.inputRevision)) return { ok: false, reason: "user_input_changed" };
    const args = selected ? { ...input, app: selected.app, executable: selected.executable } : input;
    const raw = await this.request("desktopTarget", args, 1400, signal, trace);
    const target = receiverSchema.safeParse(raw).data;
    if (target && selected && (target.app !== selected.app || target.executable !== selected.executable || target.launcherKind))
      return { ok: false, reason: "application_identity_changed" };
    if (target && (!target.unlaunched || selected)) return target;
    const failure = dispatchSchema.safeParse(raw).data;
    const reason = failure?.ok === false ? failure.reason ?? "target_unavailable" : "target_unavailable";
    sideDiveDiagnostic("desktop.target_refused", { reason, command: input.action }, trace);
    return { ok: false, reason };
  }
  async desktopInput(input: DesktopInput, receiver: Receiver, signal: AbortSignal, trace: string) {
    const { pid, app, executable, launch, label } = receiver;
    // Detect a stalled helper, not a slow editor. Progress from this
    // request can extend the wait, never resolve it as a successful input.
    const duration = 12000;
    const raw = await this.request("desktopInput", { ...input, app, pid, executable, launch, label }, duration, signal, trace);
    return dispatchSchema.safeParse(raw).data ?? { dispatch: "uncertain" as const, reason: "no_receipt" };
  }
  async desktopShortcuts(generation: number, revision: number, titles: readonly string[], signal: AbortSignal) {
    if (signal.aborted || !titles.length) return;
    const source = this.hostWindow?.();
    const reply = await this.request("desktopShortcuts", { generation, revision, titles }, 550, signal);
    if (!signal.aborted && source === this.hostWindow?.()) return shortcutHints(titles, reply);
  }
  async desktopRead(generation: number, revision: number, detail?: true) {
    const source = this.hostWindow?.();
    // Recognition can start up slowly. The request never blocks input or capture.
    const result = await this.request("desktopRead", { generation, revision, ...(detail && { detail }) }, 18000);
    if (source !== this.hostWindow?.()) return;
    return desktopReading.safeParse(result).data?.lines;
  }
  desktopRetain(generation: number) { void this.request("desktopRetain", { generation }); }
  desktopStop() {
    this.captureFailure = undefined;
    void this.request("desktopStop");
  }
  private retireWatch() {
    this.firstPicture?.();
    this.firstPicture = undefined;
    return ++this.serial;
  }
  async watch(pid: number, window: number) {
    const serial = this.retireWatch();
    const previous = this.change;
    const reply = await this.request("watch", { pid, window });
    const start = frameSchema.safeParse(reply).data;
    if (serial !== this.serial) return;
    if (!start || start.window !== window || start.pid !== pid) {
      this.video?.bind();
      return;
    }
    // Private transport hint, kept out of the model's frame and input proof.
    const delivery = z.object({ deliveryFPS: z.number() }).safeParse(reply).data;
    this.video?.bind(start, delivery?.deliveryFPS);
    // SCStream starts asynchronously. No input can be bound to a revisionless
    // image, even if the window number and geometry have stayed the same.
    if (start.revision != null) return start;
    // The notice only wakes the control read. It carries no geometry or
    // permission check. Never use it as the first observation itself.
    let ready = false, invalid = false;
    let wake: (() => void) | undefined;
    const notice = (n?: FrameNotice) => {
      if (n && (n.pid !== pid || n.window !== window || n.generation !== start.generation)) return;
      if (!n || n.invalidated) invalid = true;
      else ready = true;
      wake?.();
    };
    this.firstPicture = notice;
    try {
      // The first change can share a pipe read with the watch reply.
      if (this.change && this.change !== previous) notice(this.change);
      for (let i = 0; i < 24 && !invalid && serial === this.serial; i++) {
        if (!ready) await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, i < 6 ? 15 : 40);
          wake = () => { clearTimeout(timer); resolve(); };
        });
        wake = undefined;
        if (invalid || serial !== this.serial) return;
        ready = false;
        const frame = await this.sample();
        if (invalid || serial !== this.serial || !frame || frame.generation !== start.generation ||
            !sameWindow(start, frame)) return;
        if (frame.revision != null) return frame;
      }
    } finally {
      if (this.firstPicture === notice) this.firstPicture = undefined;
    }
    return;
  }
  async locate(pid: number, window: number) {
    return frameSchema.safeParse(await this.request("locate", { pid, window })).data;
  }
  async markSurfaces(owners: MarkOwner[], overlays: number[]): Promise<MarkSurface[] | undefined> {
    if (!owners.length || owners.length > 12) return;
    const reply = surfacesSchema.safeParse(await this.request("markSurfaces", {
      owners: owners.map(({ pid, window }) => ({ pid, window })),
      overlays,
    })).data;
    if (!reply) return;
    const seen = new Set<number>();
    for (const { pid, window, rect: [x, y, w, h], visible } of reply.surfaces) {
      if (seen.has(window) || !owners.some((o) => o.pid === pid && o.window === window)) return;
      seen.add(window);
      if (visible.some(([a, b, c, d]) => a < x || b < y || a + c > x + w || b + d > y + h)) return;
    }
    return reply.surfaces;
  }
  async inspect(source: Frame, signal: AbortSignal): Promise<Inspection> {
    const stale = { reason: "stale_context" } as const;
    if (signal.aborted || this.disposed) return stale;
    if (source.inspection) return { reason: "no_more_detail" };
    const { pid, window, generation, revision, inputRevision, captureTime, capturedAt, pictureSize } = source;
    if (!generation || !revision || !captureTime || !pictureSize || capturedAt == null ||
        (source.retiredCaptureTime ?? 0) >= captureTime ||
        !hasInputBoundary(source) || inputStatus(source) !== "ready" ||
        (this.input?.inputRevision ?? 0) > source.inputRevision) return stale;
    const serial = this.serial;
    const reply = await this.request("inspect", { pid, window, generation, revision, inputRevision, captureTime }, 1500, signal);
    if (signal.aborted || serial !== this.serial || this.disposed ||
        (this.input?.inputRevision ?? 0) > source.inputRevision) return stale;
    const refusal = inspectionRefusal.safeParse(reply).data;
    if (refusal) return { reason: refusal.reason };
    if (!reply || typeof reply !== "object" || !("ok" in reply) || reply.ok !== true) return stale;
    const frame = frameSchema.safeParse(reply).data;
    // Keep the original tree and input coordinate system. Only a newer
    // exposure on the same unchanged window can accompany that tree.
    if (!frame?.inspection || !sameFrame(source, frame) || frame.rect.some((v, i) => v !== source.rect[i]) ||
        !frame.captureTime || frame.captureTime <= captureTime || frame.capturedAt == null ||
        frame.capturedAt <= Math.max(source.time, capturedAt) || frame.capturedAt > frame.time + 0.05 ||
        !frame.pictureSize || frame.inspectionSize || !frame.pictureSize.every((v, i) =>
          v > pictureSize[i] && (!source.inspectionSize || v === source.inspectionSize[i])) ||
        inputStatus(source, frame) !== "ready" || frame.inputRevision !== inputRevision || !frame.jpeg) return stale;
    const bytes = Buffer.from(frame.jpeg, "base64");
    if (bytes.length < 4 || bytes.length >= 2_000_000 || bytes.readUInt16BE(0) !== 0xffd8 ||
        bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return stale;
    return { frame };
  }
  // The duplex media clock can read the currently bound video stream even
  // during a tool call. It never asks the helper to take a separate picture.
  async sampleStream() {
    const video = this.video;
    const serial = this.serial;
    if (!video?.active) return;
    const sample = frameSchema.safeParse(await this.request("sample", { image: false })).data;
    if (!sample || serial !== this.serial || this.video !== video) return;
    const picture = await video.sample(sample);
    if (!this.disposed && serial === this.serial && this.video === video && video.active) return picture;
  }
  async sample(image = false, after?: number) {
    const serial = this.serial;
    const video = image && this.video?.active ? this.video : undefined;
    let sample = frameSchema.safeParse(await this.request("sample", { image: image && !video })).data;
    if (serial !== this.serial || !sample) return;
    if (!image) return sample;
    const threshold = after != null && Number.isFinite(after) && after >= 0
      ? Math.max(after, sample.time - 0.12) : undefined;
    if (video) {
      const picture = await video.sample(sample, threshold);
      if (serial !== this.serial || this.disposed) return;
      if (picture && this.video === video) return picture;
    }
    // On a stationary window the stream can keep the same buffer forever.
    // Ask for one newer presentation only after giving live video priority.
    if (threshold != null && (sample.capturedAt ?? -Infinity) <= threshold) {
      const { pid, window, generation, captureTime, revision, capturedAt } = sample;
      delete sample.jpeg;
      if (generation == null || !revision || !captureTime || capturedAt == null ||
          threshold > sample.time || sample.keysDown || sample.buttonsDown) return sample;
      const next = frameSchema.safeParse(await this.request("sample", {
        image: !video, pid, window, generation, freshAfter: threshold,
      })).data;
      if (serial !== this.serial || this.disposed || !next || next.generation !== generation ||
          !sameWindow(sample, next) || next.time < sample.time || (next.revision ?? 0) < revision ||
          (next.inputRevision ?? 0) < (sample.inputRevision ?? 0) ||
          !next.captureTime || next.captureTime <= (next.retiredCaptureTime ?? 0) ||
          next.capturedAt == null || next.capturedAt > next.time + 0.05) return;
      const unchanged = next.capturedAt === capturedAt && next.captureTime === captureTime && next.revision === revision;
      if (!unchanged && (next.capturedAt <= capturedAt || next.captureTime <= captureTime)) return;
      // An old helper or delayed capture can still supply metadata. Never
      // give its old JPEG a new identity, even on identical window content.
      if (next.capturedAt <= threshold || next.time - next.capturedAt > 0.12 || next.keysDown || next.buttonsDown) {
        delete next.jpeg;
        return next;
      }
      sample = next;
      if (video) {
        const picture = await video.sample(sample, threshold);
        if (serial !== this.serial || this.disposed) return;
        if (picture && this.video === video) return picture;
      }
    }
    if (!video) return sample;
    // The auxiliary encoder can be late or disconnected. Retain the
    // existing bound JPEG fallback for the same window and generation.
    const fallback = frameSchema.safeParse(await this.request("sample", { image: true })).data;
    return serial === this.serial && fallback && fallback.generation === sample.generation &&
      sameWindow(sample, fallback) ? fallback : undefined;
  }
  clear() {
    this.retireWatch();
    this.video?.bind();
    this.change = undefined;
    void this.request("clear");
  }
  dispose() {
    this.disposed = true;
    if (this.child) this.lost(this.child);
  }
}
