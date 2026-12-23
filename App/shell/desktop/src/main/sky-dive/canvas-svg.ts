import type { Drawing } from "./canvas.js";
import { inkCurve, inkSpeed, markerOutline, markerPaint, penOutline, penRadii } from "./canvas-brush.js";

export function svg<T extends keyof SVGElementTagNameMap>(tag: T, attrs: Record<string, string | number>) {
  const item = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [key, value] of Object.entries(attrs)) item.setAttribute(key, String(value));
  return item;
}

// When a new annotation arrives the overlay is rebuilt, including old
// strokes. Carry only the distance already played, never the prior geometry.
export type InkPlayback = { start: number; offset: number; distance: number; rate: number };
type InkPath = Pick<Drawing, "points" | "color" | "width" | "speed" | "times" | "marker">;
type Surface = {
  width: number;
  height: number;
  surfaceHeight?: number;
  reveal?: string;
  previous?: InkPlayback;
};

export function drawInkPath(group: SVGGElement, stroke: InkPath, surface: Surface): InkPlayback {
  const { points, width = 3, speed, times, marker } = stroke;
  const color = group.getAttribute("stroke") ?? "AccentColor";
  const curve = inkCurve(points);
  const distance = curve.distanceTravelled;
  if (marker) {
    group.append(
      svg("path", { d: markerOutline(points, width), stroke: "none", ...markerPaint(stroke.color) }),
    );
  } else if (speed || times || !distance) {
    const radii = penRadii(
      points,
      width,
      speed ?? inkSpeed,
      times,
      curve,
      surface.surfaceHeight ?? surface.height,
    );
    const outline = penOutline(points, curve, radii);
    if (outline) group.append(svg("path", { d: outline, fill: color, stroke: "none" }));
    else
      group.append(
        svg("circle", { cx: points[0][0], cy: points[0][1], r: radii[0], fill: color, stroke: "none" }),
      );
  } else group.append(svg("path", { d: curve.path }));

  const start = performance.now();
  const rate = ((speed ?? inkSpeed) * 4) / 1000;
  const { previous, reveal: id } = surface;
  const played = previous
    ? Math.min(previous.distance, previous.offset + (start - previous.start) * previous.rate)
    : 0;
  const offset = id && speed ? Math.min(played, distance) : distance;
  if (id && offset < distance) {
    const mask = svg("mask", {
      id,
      maskUnits: "userSpaceOnUse",
      x: 0,
      y: 0,
      width: surface.width,
      height: surface.height,
    });
    const guide = svg("path", {
      d: curve.path,
      fill: "none",
      stroke: "white",
      "stroke-width": width * 2,
      "stroke-linecap": "round",
      pathLength: 1,
      "stroke-dasharray": "1 1",
    });
    mask.append(guide);
    const shape = group.firstElementChild!;
    shape.setAttribute("mask", "url(#" + id + ")");
    group.append(mask);
    const animation = guide.animate(
      [{ strokeDashoffset: String(1 - offset / distance) }, { strokeDashoffset: "0" }],
      {
        duration: (distance - offset) / rate,
      },
    );
    // Once revealed, draw the original stroke directly. Keeping an elapsed
    // mask would composite its edges a second time, particularly on fine ink.
    animation?.addEventListener(
      "finish",
      () => {
        shape.removeAttribute("mask");
        mask.remove();
      },
      { once: true },
    );
  }
  return { start, offset, distance, rate };
}
