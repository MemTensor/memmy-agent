import { desktopPictureTarget, type DesktopPictureLayout } from "./desktop-picture.js";
import type { DesktopObservation } from "./desktop-vision.js";
import type { Point } from "./contract.js";
import { replyTwoLines, replyWidth } from "./reply-placement.js";

export function replyPicture(layout: DesktopPictureLayout) {
  const tile = layout.displays.find(d => d.displayID === layout.activeDisplayID && d.available && d.role !== "thumbnail");
  if (!tile || ![...layout.size, ...tile.bounds.slice(2), ...tile.imageRect.slice(2)].every(n => n > 0 && Number.isFinite(n))) return;
  return {
    width: layout.size[0], height: layout.size[1],
    cardWidth: Math.ceil(replyWidth * tile.imageRect[2] / tile.bounds[2]),
    cardHeight: Math.ceil(replyTwoLines * tile.imageRect[3] / tile.bounds[3]),
  };
}

// A placement hint is never an action target or a reason to reject a lookup.
export function progressPosition(view: DesktopObservation, pixel?: Point) {
  if (!pixel || pixel.some((n, i) => !Number.isSafeInteger(n) || n < 0 || n >= view.layout.size[i])) return;
  let current: DesktopPictureLayout | undefined;
  try { current = view.currentLayout(); } catch { return; }
  if (!current) return;
  const target = desktopPictureTarget(view.layout, current, pixel);
  if (target?.kind !== "point" || !target.point.every(Number.isFinite)) return;
  return { display: target.displayID, anchor: [...target.point] as Point };
}
