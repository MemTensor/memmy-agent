import type { CanvasPage, Drawing } from "./canvas.js";
import type { Box, Mark, Point } from "./contract.js";

// The native profile places shapes in screenshot pixels. displayMarks has
// already converted them to desktop points. Map only the paper to the SVG.
const sizes: Record<string, number> = {
  largetitle: 26, title1: 22, title2: 17, title3: 15, headline: 13, body: 13,
  callout: 12, subheadline: 11, footnote: 10, caption1: 10, caption2: 10,
};

export function contains([x, y, w, h]: Box, [u, v]: Point) {
  return u >= x && v >= y && u < x + w && v < y + h;
}

export function center(mark: Mark): Point {
  const [x, y, w, h] = mark.rect;
  return [x + w / 2, y + h / 2];
}

export function projectDrawing(mark: Mark, paper: Box, window: Box = paper): Omit<Drawing, "id"> | undefined {
  const [x, y, w, h] = paper;
  if (!(w > 0 && h > 0) || !contains(paper, center(mark))) return;
  const scale = Math.min(1000 / w, 625 / h);
  const source = mark.kind === "note" ? [center(mark)] : mark.points;
  if (!source?.length || !source.every(p => contains(window, p))) return;
  // A picture pixel can straddle a fractional paper edge. Intersect a
  // rectangle with the paper instead of detaching the entire layer. Never
  // pull a desktop-spanning shape into the window or bend a line to fit.
  const rectangle = mark.kind === "rect" || mark.kind === "box" || mark.kind === "fill";
  if (!rectangle && !source.every(p => contains(paper, p))) return;
  const points = source.map(([u, v]): Point => [
    Math.max(0, Math.min(1000, (u - x) * 1000 / w)),
    Math.max(0, Math.min(625, (v - y) * 625 / h)),
  ]);
  const color = mark.stroke ?? mark.color ?? "#ff383c";
  const width = (mark.thickness ?? 2) * scale;
  const base = { op: "ink" as const, points, color, nativeId: mark.drawingId };
  switch (mark.kind) {
    case "note":
      return { ...base, kind: "text", text: mark.label, size: (sizes[mark.textStyle ?? "body"] ?? 13) * scale };
    case "line":
      return { ...base, kind: "line", width };
    case "stroke":
      return { ...base, kind: "path", width };
    case "ring":
    case "box":
    case "fill":
    case "rect":
      return {
        ...base, kind: mark.kind === "ring" ? "oval" : "box", fill: mark.fill,
        width: mark.fill && !mark.stroke ? 0 : width,
        cornerRadius: (mark.radius ?? 0) * scale,
      };
  }
}

export function applyDrawing(page: CanvasPage, shape: Omit<Drawing, "id">, group: symbol) {
  const replace = shape.nativeId ? page.strokes.find(s => s.nativeId === shape.nativeId)?.id : undefined;
  return page.apply({ ...shape, replace }, group);
}
