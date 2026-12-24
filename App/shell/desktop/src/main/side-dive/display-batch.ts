import { z } from "zod";
import type { DesktopObservation } from "./desktop-vision.js";
import { canPlanDisplayInput, commandScreen, coordinates, decodeDisplayCommand, observedTargetPresent, type DisplayCommand } from "./display-command.js";
import type { Request } from "./model-protocol.js";
import type { SpokenRequest } from "./voice-interpretation.js";

const batch = z.object({
  op: z.literal("batch"), steps: z.array(z.record(z.string(), z.unknown())).min(1),
  verify: z.boolean().optional(),
}).strict();

// A batch is a proposal for independent inputs on one grid. Validate
// every member before yielding the first. Never borrow a frame from an
// unobserved future or smuggle a terminal answer into an input proposal.
export function decodeDisplayBatch(value: unknown, input: Request) {
  const view = input.desktop;
  if (!input.displayBatch || !view || input.speaking || input.displayReview || input.displayRecall)
    throw Error("This observation does not accept batches");
  const { steps: rows, verify } = batch.parse(value);
  return rows.map((raw, index) => {
    const step = decodeDisplayCommand(JSON.stringify(raw), view, false, input.visibleText);
    switch (step.op) {
      case "click": case "move": case "drag": case "scroll":
      case "key": case "type": case "hotkey": case "open_app": {
        const usesPointer = raw.type === "computer.scroll" || (raw.type === "computer.move" &&
          [raw.x, raw.y].some(axis => axis && typeof axis === "object" && "relative" in axis));
        if (!canPlanDisplayInput(step, view) || step.grid?.some((n, i) => n !== view.layout.size[i]) ||
            (index && (step.cursor || usesPointer)) || (index < rows.length - 1 && step.verify))
          throw Error("Observe the next frame before planning the remaining inputs");
        if (verify && index === rows.length - 1) step.verify = true;
        return step;
      }
      default: throw Error("Batch members must be native input commands");
    }
  });
}

export interface PendingBatch {
  origin: DesktopObservation;
  revision: number;
  request: SpokenRequest;
  steps: readonly DisplayCommand[];
  previous: DisplayCommand;
  afterMs: number;
}

// Reuse costs one native receipt and one fresh observation per action.
// A mismatch only expires this prediction. The model receives the latest
// screen, may choose any command again, and sees what has already run.
export function nextBatchInput(pending: PendingBatch, now: DesktopObservation, revision: number) {
  const { origin, previous, steps, afterMs } = pending;
  const first = origin.layout, last = now.layout;
  const command = steps[0];
  if (!command || pending.revision !== revision || !now.current() ||
      now.boundary?.inputRevision == null || now.boundary.inputRevision !== origin.boundary?.inputRevision ||
      now.boundary.keysDown !== false || now.boundary.buttonsDown !== false ||
      first.generation !== last.generation || first.activeDisplayID !== last.activeDisplayID ||
      first.size.some((n, i) => n !== last.size[i]) ||
      (last.displays.find(tile => tile.role === "main")?.captureTime ?? 0) <= afterMs) return;
  // The pixel comparison is scoped to the detailed display. A prediction
  // on another tile needs a new decision after the preceding receipt.
  const target = commandScreen(command, now);
  if (target != null && target !== last.activeDisplayID) return;
  if (!observedTargetPresent(command, now)) return;
  const points = coordinates(command);
  if (points.length && !origin.unchanged?.(now, points)) return;
  if (command.op === "key" || command.op === "hotkey" || command.op === "type") {
    const focus = now.keyboardFocus;
    // A predicted click-to-focus sequence needs evidence that the click
    // actually placed focus there. A window-only hint does not identify a
    // field. Ordinary live commands can still use blind keyboard input.
    if (!focus || focus.windowOnly) return;
    if (previous.op === "click") {
      const [left, top, right, bottom] = focus.rect;
      if (previous.x < left || previous.x > right || previous.y < top || previous.y > bottom) return;
    } else if (!origin.keyboardFocus || origin.keyboardFocus.kind !== focus.kind ||
        focus.rect.some((n, i) => n !== origin.keyboardFocus!.rect[i])) return;
  }
  return command;
}
