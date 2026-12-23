import type { CanvasPoint as Point } from "./canvas.js";

export const penWidth = 8.36;
export const eraserWidth = 30;
export const inkSpeed = 480;
export const selectionSpeed = 1440;
const clamp = (v: number, low: number, high: number) => Math.min(high, Math.max(low, v));
const round = (n: number) => Math.round(n * 1000) / 1000;
const xy = ([x, y]: Point) => round(x) + " " + round(y);
const distance = (a: Point, b: Point) => Math.hypot(b[0] - a[0], b[1] - a[1]);

export function markerPaint(color?: string) {
  const opacity = !color ? 0.6 : color.length === 9 ? Math.min(0.8, parseInt(color.slice(7), 16) / 255) : 0.8;
  return { fill: color?.slice(0, 7) ?? "AccentColor", opacity };
}
export function labelPaint(color?: string, background?: string) {
  if (color) return color;
  if (!background || background === "system") return "CanvasText";
  const [r, g, b] = [1, 3, 5].map((offset) => {
    const v = parseInt(background.slice(offset, offset + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.179 ? "#000000" : "#ffffff";
}

// RasterInkMarker sweeps a thin, rotating rectangular nib. Each new hull
// also covers the last orientation so a turn does not leave an open seam.
function convexHull(points: Point[]) {
  const sorted = points.sort(([x, y], [u, v]) => x - u || y - v);
  const half = (input: Point[]) => {
    const line: Point[] = [];
    for (const p of input) {
      while (line.length >= 2) {
        const a = line.at(-2)!,
          b = line.at(-1)!;
        if ((b[0] - a[0]) * (p[1] - a[1]) > (b[1] - a[1]) * (p[0] - a[0])) break;
        line.pop();
      }
      line.push(p);
    }
    line.pop();
    return line;
  };
  return half(sorted).concat(half(sorted.reverse()));
}
export function markerHulls(points: Point[], size: number) {
  const width = clamp(size, 0.5, 16384);
  const depth = Math.max(0.5, width * 0.015),
    radius = width * 0.5;
  let previous: Point[] = [];
  const hulls: Point[][] = [];
  const segment = (a: Point, b: Point) => {
    const angle = Math.atan2(b[1] - a[1], b[0] - a[0]);
    const c = Math.cos(angle),
      s = Math.sin(angle);
    const nib = ([x, y]: Point) => {
      const offset = (u: number, v: number): Point => [x + u * c - v * s, y + u * s + v * c];
      return [offset(-depth, -radius), offset(depth, -radius), offset(depth, radius), offset(-depth, radius)];
    };
    const end = nib(b);
    const hull = convexHull([...previous, ...nib(a), ...end]);
    previous = end;
    hulls.push(hull);
  };
  for (let i = 1; i < points.length; i++) {
    if (distance(points[i - 1], points[i])) segment(points[i - 1], points[i]);
  }
  if (!hulls.length) segment(points[0], points[0]);
  return hulls;
}
export function markerOutline(points: Point[], size: number) {
  return markerHulls(points, size)
    .map((hull) => "M" + hull.map(xy).join(" L") + "Z")
    .join("");
}

function tangent(a: Point, b: Point, length: number): Point {
  const scale = Math.min(1, length / Math.max(0.001, distance(a, b) * 0.5)) * 0.5;
  return [(b[0] - a[0]) * scale, (b[1] - a[1]) * scale];
}

// InkMotion uses cubic Hermite segments. The outgoing tangent of one
// segment is the incoming tangent for the next, capped by that segment.
// Converting to cubic Beziers keeps SVG path size linear in the input.
export function inkCurve(points: Point[]) {
  const samples: { start: Point; end: Point; length: number; count: number }[] = [];
  let incoming: Point | undefined;
  let path = "M" + xy(points[0]);
  let distanceTravelled = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1],
      b = points[i],
      c = points[i + 1] ?? b;
    const chord = distance(a, b);
    const start = incoming
      ? tangent([0, 0], [incoming[0] * 2, incoming[1] * 2], chord)
      : tangent(a, b, chord);
    const end = tangent(a, c, chord);
    const cross = (u: number, v: number) => Math.abs((b[0] - a[0]) * v - (b[1] - a[1]) * u);
    const straight = cross(...start) <= 0.001 && cross(c[0] - b[0], c[1] - b[1]) <= 0.001;
    const count = straight ? 1 : clamp(Math.ceil(chord / 3), 1, 256);
    // Measure the same Hermite samples that drive playback. Using the
    // chord shortens turns and can make adjacent strokes finish too soon.
    let previous = a,
      length = 0;
    for (let n = 1; n <= count; n++) {
      const t = n / count,
        left = 1 - t;
      const axis = (k: 0 | 1) =>
        a[k] + (b[k] - a[k]) * t * t * (3 - 2 * t) + t * left * (left * start[k] - t * end[k]);
      const sample: Point = n === count ? b : [axis(0), axis(1)];
      length += distance(previous, sample);
      previous = sample;
    }
    incoming = end;
    distanceTravelled += length;
    samples.push({ start, end, length, count });
    path +=
      " C" +
      xy([a[0] + start[0] / 3, a[1] + start[1] / 3]) +
      " " +
      xy([b[0] - end[0] / 3, b[1] - end[1] / 3]) +
      " " +
      xy(b);
  }
  if (!distanceTravelled) path += " l0 0";
  return { path, distanceTravelled, samples };
}

// RasterInkPen smooths velocity in canvas heights per second. Pressure
// responds more slowly. Keep the resulting radius separate from the
// pointer width so that hit testing is independent of pen speed.
export function penRadii(
  points: Point[],
  width: number,
  speed: number,
  times?: number[],
  curve?: ReturnType<typeof inkCurve>,
  surfaceHeight = 625,
) {
  let velocity = 0,
    pressure = 0.35;
  return points.map((point, i) => {
    if (i) {
      const d = curve?.samples[i - 1].length ?? distance(point, points[i - 1]);
      const elapsed = times ? (times[i] - times[i - 1]) / 1000 : d / speed;
      // The 50 ms cap belongs to a single update, not a full model
      // segment. Step generated motion at the nominal 120 Hz clock.
      const frames = times ? 1 : Math.max(1, Math.ceil(elapsed * 120));
      const dt = Math.min(0.05, elapsed / frames);
      if (dt > 0) {
        const rate = d / frames / surfaceHeight / dt;
        const v = 1 - Math.exp(-10 * dt),
          p = 1 - Math.exp(-6 * dt);
        for (let frame = 0; frame < frames; frame++) {
          const priorV = velocity,
            priorP = pressure;
          velocity += (rate - velocity) * v;
          const target = clamp(1.18 - 0.95 * velocity, 0.12, 1);
          pressure += (target - pressure) * p;
          if (velocity === priorV && pressure === priorP) break;
        }
      }
    }
    const widthScale = clamp(1.12 - 0.3 * velocity, 0.55, 1.12) / 1.12;
    return 1.4 * Math.max(0.5, width) * 0.25 * widthScale * ((0.0042 * pressure + 0.0016) / 0.0058);
  });
}

// The editable surface uses vector outlines instead of a bitmap. Follow
// both sides of the same cubic with round tips and each waypoint's radius.
export function penOutline(points: Point[], curve: ReturnType<typeof inkCurve>, radii: number[]) {
  if (!curve.distanceTravelled) return;
  const offsets = points.map(([x, y], i) => {
    let tangent = curve.samples[i]?.start ?? curve.samples[i - 1].end;
    let length = Math.hypot(...tangent);
    if (!length) {
      const a = points[i - 1] ?? points[i],
        b = points[i + 1] ?? points[i];
      tangent = [b[0] - a[0], b[1] - a[1]];
      length = Math.hypot(...tangent) || 1;
    }
    const r = radii[i] / length;
    return (sign: number, control: Point = [0, 0], direction = 1) =>
      xy([
        x - sign * tangent[1] * r + (direction * control[0]) / 3,
        y + sign * tangent[0] * r + (direction * control[1]) / 3,
      ]);
  });
  const tip = (i: number, sign: number) =>
    " A" + round(radii[i]) + " " + round(radii[i]) + " 0 0 0 " + offsets[i](sign);
  let path = "M" + offsets[0](1);
  curve.samples.forEach(({ start, end }, i) => {
    path += " C" + offsets[i](1, start) + " " + offsets[i + 1](1, end, -1) + " " + offsets[i + 1](1);
  });
  path += tip(points.length - 1, -1);
  for (let i = curve.samples.length - 1; i >= 0; i--) {
    const { start, end } = curve.samples[i];
    path += " C" + offsets[i + 1](-1, end, -1) + " " + offsets[i](-1, start) + " " + offsets[i](-1);
  }
  return path + tip(0, 1) + "Z";
}
