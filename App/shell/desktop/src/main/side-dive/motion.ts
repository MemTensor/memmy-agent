import type { SideDiveSpeed } from "@memmy/desktop-interface";
import type { Mark, Point } from "./contract.js";

// Local desktop points. The native speed presets are calibrated to a
// 600-point move. Explicitly timed straight drags have no log scaling.
export function moveTime(distance: number, preset: SideDiveSpeed, straightDrag = false) {
  if (preset === "fast" || !Number.isFinite(distance) || distance <= 0) return 0;
  const rate = preset === "balanced" ? 5200 : 2600;
  const length = straightDrag ? distance : (600 * Math.log1p(distance / 100)) / Math.log(7);
  return Math.ceil((length / rate) * 1e9) / 1e6;
}

export function moveProgress(fraction: number, straightDrag = false) {
  const t = Math.max(0, Math.min(1, fraction));
  if (straightDrag) return t * t * (3 - 2 * t);
  return (1 - (1 + 7 * t) * Math.exp(-7 * t)) / (1 - 8 * Math.exp(-7));
}

export function dragSegments(points: Point[], speed: SideDiveSpeed) {
  return points.slice(1).map((end, index) => {
    const origin = points[index];
    return {
      origin, end,
      duration: moveTime(Math.hypot(end[0] - origin[0], end[1] - origin[1]), speed, true),
    };
  });
}

// Mirrors SideDiveDrag. Hold the origin for one tick so the first event
// stays at 16 ms. Even a fast drag needs an intermediate dragged sample.
export const dragTickMS = 8;
export function liveDragSegments(points: Point[], speed: SideDiveSpeed, pauses?: readonly number[]) {
  const travel: ReturnType<typeof dragSegments> = [];
  let started = false;
  let pause = pauses?.[0] ?? 0;
  for (const [i, segment] of dragSegments(points, speed).entries()) {
    const { origin, end } = segment;
    const dx = end[0] - origin[0], dy = end[1] - origin[1];
    const extent = Math.max(Math.abs(dx), Math.abs(dy));
    if (!extent) {
      // Two requested anchors can round to the same window pixel.
      pause += pauses?.[i + 1] ?? 0;
      continue;
    }
    if (pause) travel.push({ origin, end: origin, duration: pause });
    if (!started) {
      travel.push({ origin, end: origin, duration: dragTickMS });
      if (extent > 2) {
        // Some controls anchor selection at the first nonzero move.
        const first: Point = [origin[0] + dx / extent, origin[1] + dy / extent];
        travel.push({ origin, end: first, duration: dragTickMS });
        segment.origin = first;
      }
      started = true;
    }
    travel.push({ ...segment, duration: Math.max(2 * dragTickMS, segment.duration) });
    pause = pauses?.[i + 1] ?? 0;
  }
  const end = points.at(-1);
  if (started && pause && end) travel.push({ origin: end, end, duration: pause });
  return travel;
}

export function liveDrag(cursor: Mark) {
  if (cursor.kind !== "cursor" || !cursor.points?.length) return;
  const segments = liveDragSegments(cursor.points, cursor.speed, cursor.pauses);
  if (!segments.length) return;
  const origin = cursor.points[0];
  const approach: Mark = {
    ...cursor, points: undefined, pauses: undefined, motion: undefined, rect: [origin[0] - 12, origin[1] - 12, 24, 24],
  };
  return {
    approach, end: cursor.points.at(-1)!,
    motion: { origin, duration: segments.reduce((sum, s) => sum + s.duration, 0) },
  };
}

export function placePointer(mark: Mark, previous?: Point) {
  const [x, y, w, h] = mark.rect;
  const to: Point = mark.points?.at(-1) ?? [x + w / 2, y + h / 2];
  const origin = mark.points?.[0] ?? previous;
  if (origin) {
    const duration = mark.points
      ? dragSegments(mark.points, mark.speed).reduce((ms, segment) => ms + segment.duration, 0)
      : moveTime(Math.hypot(to[0] - origin[0], to[1] - origin[1]), mark.speed);
    if (duration > 0) mark.motion = { origin, duration };
  }
  return to;
}

// Both desktop cursors use the tip as their local origin. Keep the animated
// transition geometry for callers that request a morphed or tucked pointer.
export function pointerPath(morph = 0, tucked = 0) {
  if (morph === 0 && tucked === 0)
    return "M0 0Q0-.8.88-.45L16.9 6.45Q18 7 16.65 7.5L10.7 9.4L15.35 15.6Q15.75 16.15 15.15 16.6L12.35 18.55Q11.7 18.9 11.3 18.4L6.85 12.05L3.75 17.05Q3.05 18.1 2.85 16.75Z";
  const shape = Math.min(1, Math.max(0, morph));
  const short = Math.min(1, Math.max(0, tucked));
  const length = 1 - shape;
  const radius = 3.45 + 1.84 * shape * shape * (3 - 2 * shape);
  if (!length)
    return `M ${-radius} 0 a ${radius} ${radius} 0 1 1 ${2 * radius} 0 a ${radius} ${radius} 0 1 1 ${-2 * radius} 0 Z`;
  const a: Point = [(9.65 - 5.938 * short) * length, (3.35 + 0.6375 * short) * length];
  const b: Point = [(3.15 + 0.562 * short) * length, (10.4 - 6.4125 * short) * length];
  const on = (p: Point, t: number): Point => [p[0] + radius * Math.cos(t), p[1] + radius * Math.sin(t)];
  const first = Math.atan2(-a[0], a[1]);
  const last = Math.atan2(b[0], -b[1]);
  const angle = 0.7448300274771152;
  const inset = 0.49 * length * (1 - short);
  const x = on(a, angle + inset);
  const y = on(b, angle - inset);
  const depth = 0.5 * Math.tan(inset) * Math.hypot(y[0] - x[0], y[1] - x[1]);
  const c: Point = [(x[0] + y[0]) / 2 - depth * Math.cos(angle), (x[1] + y[1]) / 2 - depth * Math.sin(angle)];
  const join = (p: Point) => [c[0] + (p[0] - c[0]) * 0.22, c[1] + (p[1] - c[1]) * 0.22];
  const arc = (end: Point) => `A${radius} ${radius} 0 0 1 ${end}`;
  return `M${on([0, 0], last)} ${arc(on([0, 0], first))} L${on(a, first)} ${arc(x)} L${join(x)} Q${c} ${join(y)} L${y} ${arc(on(b, last))} Z`;
}

export const rippleTime = 400;
export function rippleFrame(progress: number) {
  const t = Math.min(1, Math.max(0, progress));
  const value = t * (2 - t);
  return {
    radius: (2.5 + 9 * value) * 1.25,
    width: 1.25 - 0.45 * value,
    opacity: (0.8 * Math.expm1(2 * (1 - t))) / Math.expm1(2),
  };
}

type Tap = { point: Point; at: number };
// Isolated clicks do not start a burst. On the second close tap, rewind
// the first ripple to the time of its own click. Never animate a preview.
export class TapBurst {
  private previous?: Tap & { emitted: boolean };
  private rings: Tap[] = [];
  record(point: Point, at: number) {
    const last = this.previous;
    const emitted = !!last && at >= last.at && at - last.at < 150;
    if (last && at < last.at) this.rings = [];
    if (last && emitted) {
      if (!last.emitted) this.rings.push({ point: last.point, at: last.at });
      this.rings.push({ point, at });
    }
    this.previous = { point, at, emitted };
    return this.active(at);
  }
  active(at: number) {
    this.rings = this.rings.filter((r) => at - r.at < rippleTime);
    return this.rings.slice();
  }
}

// The press and release ramps are independent. The unpressed outline
// is scaled by 1.04 and the downstroke tilts about the pointer's tip.
export function pressFrame(now: number, start: number, release?: number) {
  const down = moveProgress((now - start) / 50, true);
  const up = release == null ? 0 : moveProgress((now - Math.max(release, start + 50)) / 200, true);
  const pressure = down * (1 - up);
  const scale = 1.04 * (1 - 0.125 * pressure);
  const x = 0.63,
    y = Math.sqrt(1 - x * x);
  const tilt = Math.cos((pressure * 25 * Math.PI) / 180) - 1;
  const cross = scale * x * y * tilt;
  return { pressure, scale, matrix: [scale * (1 + tilt * x * x), cross, cross, scale * (1 + tilt * y * y), 0, 0] };
}
