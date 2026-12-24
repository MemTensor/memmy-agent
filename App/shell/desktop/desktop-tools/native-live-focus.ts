import { spawn, type ChildProcessByStdio } from "node:child_process";
import { isAbsolute } from "node:path";
import { createInterface, type Interface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { z } from "zod";
import {
  nativeFocusSnapshot,
  OcuUserYielded,
  restoreNativeFocus,
  withMacFocusGuard,
  type FocusSnapshot,
} from "../../../memmy-agent/src/tools/computer-use/mac-focus-guard.js";

export type LiveFocusResult = { isError?: boolean; _meta?: { memmyComputerUse?: unknown } };

function focusMetadata(result?: LiveFocusResult): Record<string, unknown> {
  const info = result?._meta?.memmyComputerUse;
  return info && typeof info === "object" && !Array.isArray(info) ? info as Record<string, unknown> : {};
}

const focus = z.object({
  pid: z.number().int().positive(),
  bundleId: z.string(),
  name: z.string(),
  inputIdle: z.number().finite().nonnegative(),
  inputSequence: z.number().int().safe().nonnegative(),
  windowId: z.number().int().min(0).max(0xffffffff),
});
export type Focus = z.infer<typeof focus>;

// Window-targeted input can update HIDIdleTime. A physical key, pointer,
// modifier, scroll or button event changes the independent counter instead.
export function sameInputBoundary(a: Focus, b: Focus) {
  return (
    !!a.windowId &&
    a.pid === b.pid &&
    a.bundleId === b.bundleId &&
    a.windowId === b.windowId &&
    a.inputSequence > 0 &&
    a.inputSequence === b.inputSequence
  );
}

// Only the native helper can attest to intentionally bringing the observed
// key window forward. An accidental focus change still belongs to the normal
// focus guard. A physical takeover must never trigger a second activation.
export function verifiedReveal(result: LiveFocusResult | undefined, window: number | undefined, after?: Focus) {
  if (!window || !after || after.windowId !== window || !result || result.isError) return false;
  const meta = focusMetadata(result);
  return (
    meta.actionDispatched === true &&
    !meta.noActionDispatched &&
    !meta.userYield &&
    !meta.guardDispatch &&
    meta.liveRevealedWindow === window &&
    meta.targetWindowID === window &&
    meta.pid === after.pid
  );
}

// A successful AX press can dismiss the sole attached sheet and restore
// its own document. The native proof applies to this action only. A change
// of PID, physical input or previously focused window invalidates it.
export function verifiedSheetReturn(
  tool: string,
  result: LiveFocusResult | undefined,
  window: number | undefined,
  before?: Focus,
  after?: Focus,
) {
  if (
    tool !== "click" ||
    !result ||
    result.isError ||
    !window ||
    !before ||
    !after ||
    !before.bundleId ||
    before.bundleId !== after.bundleId ||
    before.pid !== after.pid ||
    !before.windowId ||
    before.windowId === window ||
    after.windowId !== window ||
    before.inputSequence <= 0 ||
    before.inputSequence !== after.inputSequence
  )
    return false;
  const m = focusMetadata(result);
  return (
    m.actionDispatched === true &&
    !m.noActionDispatched &&
    !m.userYield &&
    !m.guardDispatch &&
    !m.noReplay &&
    !m.stateChanged &&
    !m.targetWindowUnavailable &&
    !m.observationUnavailable &&
    m.deliveryMethod === "accessibility_action" &&
    m.pid === before.pid &&
    m.targetWindowID === window &&
    m.liveDismissedSheet === before.windowId &&
    m.liveRevealedWindow == null &&
    m.liveSheet == null &&
    typeof m.observationID === "string" &&
    m.observationID.length > 0 &&
    m.observationID.length <= 128 &&
    Array.isArray(m.relatedWindowIDs) &&
    m.relatedWindowIDs.length === 0
  );
}

export class LiveFocus {
  private child?: ChildProcessByStdio<Writable, Readable, null>;
  private reader?: Interface;
  private lines?: AsyncIterator<string>;
  private after?: { focus: Focus; target: string; window: number; idle: number };
  private reading = false;
  private cycle = 0;

  start(path: string) {
    if (this.child || !isAbsolute(path)) return;
    const child = (this.child = spawn(path, ["stream"], { stdio: ["pipe", "pipe", "ignore"] }));
    const reader = (this.reader = createInterface({ input: child.stdout }));
    const close = () => {
      if (this.child === child) this.close();
    };
    child.stdin.once("error", close);
    child.stdout.once("error", close);
    child.once("error", close);
    reader.once("error", close);
    child.once("exit", close);
    this.lines = reader[Symbol.asyncIterator]();
  }
  close() {
    this.cycle++;
    this.after = undefined;
    const child = this.child;
    this.child = undefined;
    this.lines = undefined;
    this.reader?.close();
    this.reader = undefined;
    if (child) {
      child.stdin.end();
      child.stdout.destroy();
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
  }
  private async sample(): Promise<Focus> {
    if (!this.child || !this.lines) return focus.parse(await nativeFocusSnapshot());
    if (this.reading) throw Error("Focus observation already in progress");
    this.reading = true;
    const timer = setTimeout(() => this.close(), 2000);
    try {
      this.child.stdin.write("snapshot\n");
      const line = await this.lines.next();
      if (line.done) throw Error("Focus stream ended");
      return focus.parse(JSON.parse(line.value));
    } catch (error) {
      this.close();
      throw error;
    } finally {
      clearTimeout(timer);
      this.reading = false;
    }
  }
  readonly guard: typeof withMacFocusGuard = async <T>(
    target: string,
    tool: string,
    invoke: () => Promise<T>,
    _deps: Parameters<typeof withMacFocusGuard>[3],
    options: NonNullable<Parameters<typeof withMacFocusGuard>[4]> = {},
  ) => {
    const cycle = this.cycle;
    const prior = this.after;
    this.after = undefined;
    const id = options.targetWindowId;
    let before: Focus | undefined, after: Focus | undefined;
    const snapshot = async (): Promise<FocusSnapshot> => {
      const current = await this.sample();
      if (!before) {
        before = current;
        if (
          tool === "click" &&
          id &&
          prior?.window === id &&
          prior.target === target &&
          sameInputBoundary(prior.focus, current)
        ) {
          // Keep the original physical input boundary for this one native
          // button sequence. Never change the measured HID idle time on disk.
          before = { ...current, inputIdle: Math.max(current.inputIdle, prior.idle) };
        }
        return before;
      }
      after = current;
      return current;
    };
    let delivered: LiveFocusResult | undefined;
    let revealedFromPanel = false;
    const checked = async () => {
      options.signal?.throwIfAborted();
      if (
        cycle !== this.cycle ||
        (tool === "click" &&
          id &&
          prior?.window === id &&
          prior.target === target &&
          (!before || !sameInputBoundary(prior.focus, before)))
      )
        throw new OcuUserYielded(false);
      const result = await invoke();
      delivered = result as LiveFocusResult;
      return result;
    };
    const result = await withMacFocusGuard(
      target,
      tool,
      checked,
      {
        snapshot,
        restore: async (priorPid, expectedPid, priorWindowId, expectedWindowId) => {
          const sheetReturn = delivered && focusMetadata(delivered).liveDismissedSheet != null;
          if (sheetReturn) {
            if (!verifiedSheetReturn(tool, delivered, id, before, after)) return false;
          } else if (!verifiedReveal(delivered, id, after)) {
            return restoreNativeFocus(priorPid, expectedPid, priorWindowId, expectedWindowId);
          }
          // Both native transitions already established the requested key
          // window. Settle the guard only on the same physical input edge.
          const settled = (
            !!before &&
            !!after &&
            before.pid === priorPid &&
            after.pid === expectedPid &&
            before.windowId === priorWindowId &&
            after.windowId === expectedWindowId &&
            before.inputSequence > 0 &&
            before.inputSequence === after.inputSequence &&
            cycle === this.cycle &&
            !options.signal?.aborted
          );
          // A targeted press may reveal its window and reset HID idle time.
          // Preserve continuity only from our own attested floating panel,
          // never from another document, a sheet, or an unknown window.
          revealedFromPanel = settled && !sheetReturn && !!priorWindowId &&
            process.env.MEMMATE_SIDE_DIVE_WORKER === "1" && priorPid === process.ppid &&
            process.env.MEMMATE_SIDE_DIVE_PANEL_PID === String(priorPid) &&
            process.env.MEMMATE_SIDE_DIVE_PANEL_ID === String(priorWindowId);
          return settled;
        },
      },
      options,
    );
    if (
      cycle === this.cycle &&
      tool === "click" &&
      id &&
      before &&
      after &&
      after.windowId === id &&
      (sameInputBoundary(before, after) || revealedFromPanel)
    ) {
      const meta = focusMetadata(result as LiveFocusResult);
      if (
        (result as LiveFocusResult)?.isError !== true &&
        meta.actionDispatched === true &&
        typeof meta.liveButtonObservation === "string" &&
        meta.liveButtonObservation.length &&
        typeof meta.observationID === "string" &&
        meta.observationID.startsWith("button-") &&
        meta.targetWindowID === id &&
        meta.pid === after.pid &&
        !meta.noReplay && !meta.stateChanged && !meta.userYield && !meta.guardDispatch &&
        !meta.noActionDispatched && !meta.targetWindowUnavailable && !meta.observationUnavailable
      ) {
        this.after = { focus: after, target, window: id, idle: before.inputIdle };
      }
    }
    return result;
  };
}
