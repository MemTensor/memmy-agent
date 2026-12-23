import type { CanvasPoint as Point, Drawing } from "./canvas.js";
import { markerHulls } from "./canvas-brush.js";

export type InkMask = { points: Point[]; outside?: boolean; eraseWidth?: number };
export type InkSelection = { outline: Point[]; strokes: Drawing[] };
export type Bounds = { x: number; y: number; w: number; h: number };

export function bounds(path: Point[], pad = 0): Bounds {
  let l = Infinity,
    t = Infinity,
    r = -Infinity,
    b = -Infinity;
  for (const [x, y] of path) {
    l = Math.min(l, x);
    t = Math.min(t, y);
    r = Math.max(r, x);
    b = Math.max(b, y);
  }
  return { x: l - pad, y: t - pad, w: r - l + 2 * pad, h: b - t + 2 * pad };
}

export function closedOutline(points: Point[]) {
  if (points.length < 4) return false;
  const [x, y] = points[0],
    [u, v] = points.at(-1)!;
  const { w, h } = bounds(points);
  return Math.hypot(u - x, v - y) <= 1e-6 && w >= 1 && h >= 1;
}

function contains(points: Point[], [x, y]: Point) {
  let inside = false;
  for (let i = 1; i < points.length; i++) {
    const [a, b] = points[i - 1],
      [c, d] = points[i];
    if (b > y !== d > y && x < a + ((c - a) * (y - b)) / (d - b)) inside = !inside;
  }
  return inside;
}

const handlePoints = {
  topLeft: [0, 0],
  topRight: [1, 0],
  bottomLeft: [0, 1],
  bottomRight: [1, 1],
  top: [0.5, 0],
  right: [1, 0.5],
  bottom: [0.5, 1],
  left: [0, 0.5],
} satisfies Record<string, Point>;
const handles = Object.values(handlePoints);
const handleNames = Object.keys(handlePoints) as (keyof typeof handlePoints)[];
export const scaleAnchors = ["auto", "center", ...handleNames] as const;
type ScaleAnchor = (typeof scaleAnchors)[number];
export function selectionHandles({ x, y, w, h }: Bounds) {
  const size = Math.min(8, Math.min(w, h) * 0.25);
  return handles.map(([u, v]) => ({ u, v, x: x + u * w, y: y + v * h, size }));
}

// A gesture on the selection boundary resizes it. Starting inside the
// outline moves it. Otherwise the next path starts a new selection.
export function selectionTarget(outline: Point[], [x, y]: Point, [u, v]: Point): Bounds | undefined {
  const box = bounds(outline);
  const positions = selectionHandles(box);
  const margin = Math.min(4, Math.min(box.w, box.h) / 6);
  const hit =
    positions.find((p) => Math.abs(p.x - x) <= p.size / 2 && Math.abs(p.y - y) <= p.size / 2) ??
    positions
      .slice(4)
      .find((p) =>
        p.u === 0.5
          ? x >= box.x && x <= box.x + box.w && Math.abs(p.y - y) <= margin
          : y >= box.y && y <= box.y + box.h && Math.abs(p.x - x) <= margin,
      );
  const dx = u - x,
    dy = v - y;
  if (!hit) {
    if (!contains(outline, [x, y])) return;
    return placed(box, [box.x + dx, box.y + dy]);
  }
  // A corner drag projects the pointer delta onto the original diagonal.
  // Keep the opposite corner fixed and apply one factor to both axes.
  if (hit.u !== 0.5 && hit.v !== 0.5) {
    const { w, h } = box;
    if (!(w > 0 && h > 0)) return;
    const ax = hit.u === 0 ? box.x + w : box.x;
    const ay = hit.v === 0 ? box.y + h : box.y;
    const dw = hit.u === 0 ? -dx : dx;
    const dh = hit.v === 0 ? -dy : dy;
    const projected = 1 + (dw * w + dh * h) / (w * w + h * h);
    const roomX = hit.u === 0 ? ax : 1000 - ax;
    const roomY = hit.v === 0 ? ay : 625 - ay;
    const factor = Math.min(roomX / w, roomY / h, Math.max(1 / w, 1 / h, projected));
    const width = Math.min(roomX, w * factor);
    const height = Math.min(roomY, h * factor);
    return { x: hit.u === 0 ? ax - width : ax, y: hit.v === 0 ? ay - height : ay, w: width, h: height };
  }
  const left = hit.u === 0 ? Math.min(box.x + box.w - 1, Math.max(0, box.x + dx)) : box.x;
  const top = hit.v === 0 ? Math.min(box.y + box.h - 1, Math.max(0, box.y + dy)) : box.y;
  const right = hit.u === 1 ? Math.max(box.x + 1, Math.min(1000, box.x + box.w + dx)) : box.x + box.w;
  const bottom = hit.v === 1 ? Math.max(box.y + 1, Math.min(625, box.y + box.h + dy)) : box.y + box.h;
  return { x: left, y: top, w: right - left, h: bottom - top };
}

// Paste positions refer to the top-left of the selection, clamped as a
// whole. Dragging an edge changes only its associated dimension.
export function placed(box: Bounds, at: Point): Bounds {
  return {
    ...box,
    x: Math.max(0, Math.min(1000 - box.w, at[0])),
    y: Math.max(0, Math.min(625 - box.h, at[1])),
  };
}

export function transformPath(path: Point[], source: Bounds, target: Bounds): Point[] {
  return path.map(([x, y]) => [
    target.x + ((x - source.x) * target.w) / source.w,
    target.y + ((y - source.y) * target.h) / source.h,
  ]);
}

export function transformStroke(stroke: Drawing, from: Bounds, to: Bounds): Drawing {
  const factor = Math.min(to.w / from.w, to.h / from.h);
  return {
    ...stroke,
    points: transformPath(stroke.points, from, to),
    ...(stroke.width != null ? { width: stroke.width * factor } : {}),
    ...(stroke.size != null ? { size: stroke.size * factor } : {}),
    ...(stroke.masks
      ? {
          masks: stroke.masks.map((m) => ({
            ...m,
            points: transformPath(m.points, from, to),
            ...(m.eraseWidth ? { eraseWidth: m.eraseWidth * factor } : {}),
          })),
        }
      : {}),
  };
}

function overlaps(a: Bounds, b: Bounds) {
  return a.x <= b.x + b.w && b.x <= a.x + a.w && a.y <= b.y + b.h && b.y <= a.y + a.h;
}
function encloses(a: Bounds, b: Bounds) {
  return b.x >= a.x && b.y >= a.y && b.x + b.w <= a.x + a.w && b.y + b.h <= a.y + a.h;
}
function addsCoverage(from: Bounds, area: Bounds, box: Bounds) {
  if (!overlaps(area, box)) return false;
  if (!overlaps(from, box)) return true;
  // Existing contact may stay a shared edge. Where there is an actual
  // overlap, the new intersection must be contained in the old one.
  const left = Math.max(area.x, box.x),
    top = Math.max(area.y, box.y),
    right = Math.min(area.x + area.w, box.x + box.w),
    bottom = Math.min(area.y + area.h, box.y + box.h);
  const eps = 1e-7;
  if (right - left <= eps || bottom - top <= eps) return false;
  return (
    left < from.x - eps ||
    top < from.y - eps ||
    right > from.x + from.w + eps ||
    bottom > from.y + from.h + eps
  );
}
// The renderer and the edit engine must agree on label geometry. A label
// outside the eraser/selection is still a complete, editable object.
export function labelLayout(stroke: Drawing) {
  const [[x, y], [u, v] = [x, y]] = stroke.points;
  const standalone = stroke.kind === "text";
  const lines = (stroke.text ?? "").split("\n");
  const columns = Math.max(
    ...lines.map((line) => Array.from(line).reduce((len, c) => len + (c.charCodeAt(0) < 128 ? 0.56 : 1), 0)),
    1,
  );
  const size = stroke.inkLabel
    ? (stroke.size ?? 18)
    : Math.max(
        8,
        Math.min(
          stroke.size ?? 24,
          (standalone ? 1000 - x - 3 : Math.max(Math.abs(u - x) - 20, 90)) / columns,
          standalone ? 72 : Math.max(18, (Math.abs(v - y) * 0.68) / lines.length),
        ),
      );
  const width = size * columns,
    height = size * (stroke.inkLabel ? 1.08 : 1.18) * lines.length;
  return {
    lines,
    size,
    x: standalone ? x : (x + u - width) / 2,
    y: (y + v - height) / 2,
    w: width,
    h: height,
  };
}
function strokeBounds(stroke: Drawing) {
  const shape = bounds(
    stroke.points,
    stroke.kind === "arrow" ? 12 + 1.5 * (stroke.width ?? 3) : (stroke.width ?? 3) / 2,
  );
  if (!stroke.text) return shape;
  const label = labelLayout(stroke);
  // Reserve a full em per glyph for wide fonts, keeping the same anchor.
  const w = Math.max(...label.lines.map((line) => Array.from(line).length * label.size), label.w);
  if (stroke.kind === "text") return { x: label.x, y: label.y, w, h: label.h };
  const x = label.x + (label.w - w) / 2;
  return bounds([
    [shape.x, shape.y],
    [shape.x + shape.w, shape.y + shape.h],
    [x, label.y],
    [x + w, label.y + label.h],
  ]);
}

// Compact adapter for the editor's existing selection scale gesture.
// Only explicit, currently visible layer IDs can be transformed. Preserve the
// entire stored path, including the parts omitted by snapshot simplification.
// A resize is atomic and retains stacking order, IDs and undo grouping.
export function scaleLayers(strokes: Drawing[], ids: readonly number[], factor: number, anchor?: ScaleAnchor) {
  const selected = new Set(ids);
  if (
    !selected.size ||
    selected.size !== ids.length ||
    !Number.isFinite(factor) ||
    factor <= 0 ||
    factor === 1 ||
    (anchor !== undefined && !scaleAnchors.includes(anchor))
  )
    return;
  const group = strokes.filter((s) => selected.has(s.id));
  if (group.length !== selected.size || group.some((s) => s.masks?.length)) return;
  const extent = (items: Drawing[]) =>
    bounds(
      items.flatMap((s): Point[] => {
        const b = strokeBounds(s);
        return [
          [b.x, b.y],
          [b.x + b.w, b.y + b.h],
        ];
      }),
    );
  // The extremal points suffice for a uniform scale of an unlabelled
  // path. Test each pivot cheaply and transform the full path only once.
  const geometry = group.map((s): Drawing => {
    if (s.points.length <= 2 || s.text) return s;
    const { x, y, w, h } = bounds(s.points);
    return { ...s, points: [[x, y], [x + w, y + h]] };
  });
  const from = extent(geometry);
  if (!(from.w > 0 && from.h > 0)) return;
  const w = from.w * factor,
    h = from.h * factor;
  if (w < 1 || h < 1 || !Number.isFinite(w + h)) return;
  // A containing background or nested detail is not a neighboring edge.
  // Only the supplied IDs move. Existing contact may stay within its old
  // bounds, but it must not grant permission to cover more of a neighbor.
  const neighbors = strokes
    .filter((s) => !selected.has(s.id))
    .map(strokeBounds)
    .filter((b) => !encloses(from, b) && !encloses(b, from));
  const center: Point = [0.5, 0.5];
  // Keep the original centered shorthand for separated objects. In an
  // existing overlap, a missing anchor may use the nearest safe handle.
  const automatic =
    anchor === "auto" || (anchor == null && factor > 1 && neighbors.some((b) => overlaps(from, b)));
  const distance = ([x, y]: Point) => Math.hypot((x - 0.5) * from.w, (y - 0.5) * from.h);
  const pivots = automatic
    ? [center, ...handles.slice().sort((a, b) => distance(a) - distance(b))]
    : [anchor == null || anchor === "center" ? center : handlePoints[anchor]];
  for (const [u, v] of pivots) {
    const to = { x: from.x + (from.w - w) * u, y: from.y + (from.h - h) * v, w, h };
    const area = extent(geometry.map((s) => transformStroke(s, from, to)));
    if (!(area.x >= 0 && area.y >= 0 && area.x + area.w <= 1000 && area.y + area.h <= 625)) continue;
    if (neighbors.some((b) => addsCoverage(from, area, b))) continue;
    return strokes.map((s) => (selected.has(s.id) ? transformStroke(s, from, to) : s));
  }
}

// Give the planner one clearance per outer selection rectangle. Nested
// detail has no independent estimate. Never infer an edit group from it.
export function selectionClearance(strokes: Drawing[]) {
  const boxes = strokes.map(strokeBounds);
  const gaps: Record<number, number> = {};
  for (const [i, a] of boxes.entries()) {
    const right = a.x + a.w,
      bottom = a.y + a.h;
    let gap = Math.min(a.x, a.y, 1000 - right, 625 - bottom);
    let nested = false;
    for (const b of boxes) {
      if (a === b || encloses(a, b)) continue;
      if (encloses(b, a)) {
        nested = true;
        break;
      }
      // The expanding rectangle reaches a diagonal neighbor only once
      // the intervals meet on both axes. Crossing edges have no clearance.
      const distance = Math.max(b.x - right, a.x - (b.x + b.w), b.y - bottom, a.y - (b.y + b.h));
      gap = Math.min(gap, distance);
    }
    if (!nested) gaps[strokes[i].id] = Math.max(0, Math.floor(gap));
  }
  return gaps;
}

function masked(stroke: Drawing, mask: InkMask): Drawing {
  return { ...stroke, masks: [...(stroke.masks ?? []), mask] };
}

// Keep both halves of a partially covered object. The renderer clips the
// original vector at the outline, so cutting a crossing line never moves
// or removes its parts outside the selection.
export function splitSelection(strokes: Drawing[], outline: Point[]) {
  const clip = bounds(outline);
  const selected: Drawing[] = [],
    remaining: Drawing[] = [];
  const rectangle =
    outline.length === 5 &&
    outline.every(
      ([x, y], i) =>
        (x === clip.x || x === clip.x + clip.w) &&
        (y === clip.y || y === clip.y + clip.h) &&
        (!i || x === outline[i - 1][0] || y === outline[i - 1][1]),
    );
  for (const stroke of strokes) {
    const b = strokeBounds(stroke);
    if (!overlaps(b, clip)) remaining.push(stroke);
    else if (
      rectangle &&
      b.x >= clip.x &&
      b.y >= clip.y &&
      b.x + b.w <= clip.x + clip.w &&
      b.y + b.h <= clip.y + clip.h
    )
      selected.push(stroke);
    else {
      remaining.push(masked(stroke, { points: outline, outside: true }));
      selected.push(masked(stroke, { points: outline }));
    }
  }
  return { selected, remaining };
}

export function erasePath(strokes: Drawing[], points: Point[], width: number) {
  if (!strokes.length) return strokes;
  const segments = markerHulls(points, width).map((hull) => ({ hull, area: bounds(hull) }));
  const mask = { points, eraseWidth: width };
  return strokes.map((s) => {
    const box = strokeBounds(s);
    const hit = segments.some(
      ({ hull, area }) =>
        overlaps(box, area) &&
        hull.every(([x, y], i) => {
          // The hull is counterclockwise. If even the most inward corner of
          // the box lies outside an edge, this nib cannot touch the object.
          const [u, v] = hull[(i + 1) % hull.length];
          const a = v < y ? box.x + box.w : box.x;
          const b = u > x ? box.y + box.h : box.y;
          return (u - x) * (b - y) >= (v - y) * (a - x);
        }),
    );
    return hit ? masked(s, mask) : s;
  });
}
