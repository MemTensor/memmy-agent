import type { z } from "zod";
import { marker } from "./contract.js";
import { desktopDrawing, type shapes } from "./drawing.js";
import type { DesktopObservation } from "./desktop-vision.js";
import type { DisplayMark } from "./finished-marks.js";

type Shape = z.infer<typeof shapes>;
type Speed = Parameters<typeof marker>[2];

// An overlay consumes the video grid, never keyboard or pointer focus.
// Project the original primitive through each visible tile. Do not clamp
// endpoints onto the wrong screen or give black padding an input target.
export function displayMarks(view: DesktopObservation, shape: Shape, speed: Speed) {
  const { layout } = view;
  if (!view.current()) return [];
  const unified = layout.topology != null;
  return layout.displays.flatMap<DisplayMark>(tile => {
    if (!tile.available || (!unified && tile.role !== "main")) return [];
    const [left, top, w, h] = tile.imageRect;
    const [x, y, width, height] = tile.bounds;
    const [pw, ph] = unified ? layout.size : [w, h];
    if (unified && "at" in shape && (shape.at[0] < left || shape.at[0] >= left + w ||
        shape.at[1] < top || shape.at[1] >= top + h)) return [];
    const rect: [number, number, number, number] = unified
      ? [x - left * width / w, y - top * height / h, pw * width / w, ph * height / h]
      : [x, y, width, height];
    const geometry = { rect, imageSize: [pw, ph] as [number, number], window: 0, elements: {} };
    const [step] = desktopDrawing(geometry, shape).steps;
    const mark = marker(step, geometry, speed);
    if (!mark) return [];
    if (!unified) return [mark];
    let [l, t, dw, dh] = mark.rect;
    if (mark.kind === "stroke" && mark.points?.length) {
      const xs = mark.points.map(p => p[0]), ys = mark.points.map(p => p[1]);
      l = Math.min(...xs); t = Math.min(...ys);
      dw = Math.max(...xs) - l; dh = Math.max(...ys) - t;
    }
    if (l >= x + width || t >= y + height || l + dw < x || t + dh < y) return [];
    // Each overlay window clips its own portion of a spanning vector.
    return [{ ...mark, display: tile.displayID }];
  });
}

export function displayMark(view: DesktopObservation, shape: Shape, speed: Speed) {
  return displayMarks(view, shape, speed)[0];
}

// One drawing may have a projection on each screen. Replace all of its
// previous fragments as a unit. Anonymous, contiguous line segments form
// one erasable stroke rather than evicting their own start from the list.
export function addDisplayMarks(previous: readonly DisplayMark[], incoming: DisplayMark[]): DisplayMark[] {
  const next = incoming[0];
  if (next?.drawingId)
    return [...previous.filter(m => m.window !== next.window || m.drawingId !== next.drawingId), ...incoming];
  const last = previous.at(-1);
  const end = last?.points?.at(-1);
  if (incoming.length === 1 && next.kind === "line" && next.points?.length === 2 &&
      last && !last.drawingId && !last.label && !next.label && last.window === next.window &&
      last.display === next.display && !last.clip && !next.clip && !last.settled &&
      (last.kind === "line" || (last.kind === "stroke" && last.brush?.kind === "polyline")) &&
      last.speed === next.speed && last.thickness === next.thickness && last.color === next.color &&
      last.fill === next.fill && last.stroke === next.stroke && last.points && last.points.length < 2048 &&
      end && end[0] === next.points[0][0] && end[1] === next.points[0][1]) {
    const points = [...last.points, next.points[1]];
    const xs = points.map(p => p[0]), ys = points.map(p => p[1]);
    const l = Math.min(...xs), t = Math.min(...ys);
    const joined: DisplayMark = { ...last, kind: "stroke", points, brush: { kind: "polyline" },
      rect: [l, t, Math.max(...xs) - l, Math.max(...ys) - t] };
    return [...previous.slice(0, -1), joined];
  }
  return [...previous, ...incoming];
}
