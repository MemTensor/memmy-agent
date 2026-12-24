import type { SideDivePosition } from "@memmy/desktop-interface";

export type PanelLayout = {
  position: SideDivePosition;
  editorHeight: number;
  maxHeight: number;
};

export function panelLayout(position: SideDivePosition, workHeight: number): PanelLayout {
  return {
    position,
    editorHeight: Math.max(20, Math.min(160, Math.floor(workHeight * 0.4))),
    // A wrapped editor also needs space for its controls and a scrollable reply.
    maxHeight: Math.max(1, Math.min(360, Math.floor(workHeight) - 1)),
  };
}

// Place the visible content near the chosen edge without extending a
// transparent native window onto a neighbouring display. The same shift
// drives both the native glass coordinates and the visual drag centre.
export function panelShift(position: SideDivePosition, width: number, content: number): number {
  if (position === "center" || content <= 0) return 0;
  const space = Math.max(0, (width - content) / 2 - 20);
  return position === "left" ? -space : space;
}

// Keep the editor (or the folded transcript) on its own centre line.
// Only slide it left if the trailing action would cross the right inset.
export function inputOffsets(
  position: SideDivePosition, width: number, input: number, caption: number, action: number,
) {
  const room = panelShift("right", width, input);
  const shift = Math.max(-room, Math.min(panelShift(position, width, input), room - action));
  const limit = panelShift("right", width, caption);
  return { input: shift, caption: caption ? Math.max(-limit, Math.min(limit, shift)) - shift : 0 };
}

export type DragSample = { at: number; distance: number; velocity: number };

export function dragSample(previous: DragSample, delta: number, at: number): DragSample {
  const seconds = Math.max(0.001, (at - previous.at) / 1000);
  const blend = 1 - Math.exp(-seconds / 0.05);
  return {
    at,
    distance: previous.distance + delta,
    velocity: previous.velocity + (delta / seconds - previous.velocity) * blend,
  };
}

// Predict a short continuation of the horizontal motion. A small movement
// returns to its original anchor. Crossing from one side to the other also
// requires the actual centre to have passed the middle anchor.
export function dragAnchor(position: SideDivePosition, width: number, content: number,
                           centre: number, motion: DragSample): SideDivePosition {
  const middle = width / 2;
  const edge = Math.min(middle, content / 2 + 20);
  if (centre < edge) return "left";
  if (centre > width - edge) return "right";
  const threshold = Math.min(48, (middle - edge) / 2);
  const travel = motion.distance + (4 / 27) * motion.velocity;
  if (position === "left") {
    if (travel <= 0 || travel < threshold) return position;
    return centre >= middle + threshold ? "right" : "center";
  }
  if (position === "right") {
    if (travel >= 0 || -travel < threshold) return position;
    return centre <= middle - threshold ? "left" : "center";
  }
  if (travel < 0 && -travel >= threshold) return "left";
  if (travel > 0 && travel >= threshold) return "right";
  return position;
}
