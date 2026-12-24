import type { Point, Step, View } from "./contract.js";
import type { ReviewPhase, ReviewPoint } from "./watch.js";

export type ReviewCommand = Extract<Step, { op: "confirm" }>;
export type Pacing = Pick<ReviewCommand, "action" | "at" | "ms"> & {
  phase: Exclude<ReviewPhase, "cancelled">;
};

export function describeReview(p: Pacing) {
  const state = p.phase === "elapsed" ? "review interval elapsed" : "user pressed Tab to continue";
  return "Pending confirm " + p.ms + " " + p.at.join(",") + " : " + p.action + ": " + state;
}

// The optional confirm command carries an absolute point on the current
// picture. The native monitor receives display points, never a future click.
export function reviewPoint(v: View, c: ReviewCommand): ReviewPoint | undefined {
  const [x, y] = c.at;
  const [w, h] = v.pictureSize ?? v.imageSize;
  if (!v.frame || !(w > 0 && h > 0 && x >= 0 && x < w && y >= 0 && y < h)) return;
  return { x: v.rect[0] + (x * v.rect[2]) / w, y: v.rect[1] + (y * v.rect[3]) / h, action: c.action, ms: c.ms };
}

// Re-check after the reviewResult. A picture change can invalidate a
// control, and a click cannot migrate to a different part of the window.
export function matchesReview(v: View, s: Step, point: ReviewPoint): boolean {
  if (s.op === "key") return true;
  if (s.op !== "click") return false;
  const x = point.x - v.rect[0],
    y = point.y - v.rect[1];
  const bounds = s.index ? v.elements[s.index] : undefined;
  if (bounds) {
    const [left, top, w, h] = bounds;
    return !v.controls?.[s.index!]?.disabled && x >= left && x < left + w && y >= top && y < top + h;
  }
  if (s.x == null || s.y == null) return false;
  return (
    Math.round((x * 1000) / v.rect[2]) === Math.round(s.x) &&
    Math.round((y * 1000) / v.rect[3]) === Math.round(s.y)
  );
}

// Supply a common picture-space reference for accessibility and image-only
// decisions. The coordinates are evidence, never input authorizations.
export function reviewTargets(v: View) {
  const [width, height] = v.pictureSize ?? v.imageSize;
  if (!width || !height) return;
  const centers: Record<string, Point> = {};
  for (const [index, element] of Object.entries(v.controls ?? {}).slice(0, 170)) {
    const box = v.elements[index];
    if (!box || element.disabled || !element.press) continue;
    const [x, y, w, h] = box;
    const px = Math.floor(((x + w / 2) * width) / v.rect[2]);
    const py = Math.floor(((y + h / 2) * height) / v.rect[3]);
    if (px >= 0 && px < width && py >= 0 && py < height) centers[index] = [px, py];
  }
  return { width, height, centers };
}
