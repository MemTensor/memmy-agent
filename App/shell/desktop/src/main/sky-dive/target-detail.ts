// A read-only magnifier for verifying a proposed point. The original
// observation remains the sole authority for coordinates. Never sample
// an extra window, a neighboring monitor or a fresh frame for the crop.
import type { DesktopObservation } from "./desktop-vision.js";
type Bitmap = { width: number; height: number; bgra: Buffer };
type Area = { x: number; y: number; width: number; height: number };
export function detailArea(size: readonly number[], point: readonly number[], context = false): Area | undefined {
  const [w, h] = size, [px, py] = point;
  if (!Number.isSafeInteger(w) || !Number.isSafeInteger(h) ||
      !Number.isSafeInteger(px) || !Number.isSafeInteger(py) ||
      px < 0 || py < 0 || px >= w || py >= h) return;
  // Keep nearby rows outside the short dimension. A status bar label
  // can be more visually salient than the tiny icon on the row above.
  const ratio = Math.max(1, Math.max(w, h) / 1280);
  const width = Math.min(Math.round((context ? 352 : 298) * ratio), w);
  const height = Math.min(Math.round((context ? 148 : 44) * ratio), h);
  return { x: Math.min(w - width, Math.max(0, px - Math.floor(width / 2))),
    y: Math.min(h - height, Math.max(0, py - Math.floor(height / 2))), width, height };
}

// Four short marks point to the exact center. The center and its
// immediate neighbors retain their original color, including swatches.
export function markDetail(bitmap: Bitmap, x: number, y: number) {
  const { bgra, width, height } = bitmap;
  if (width * height * 4 !== bgra.length || !Number.isSafeInteger(x) || !Number.isSafeInteger(y) ||
      x < 0 || x >= width || y < 0 || y >= height) return;
  const paint = (i: number, j: number, border: boolean) => {
    if (i < 0 || j < 0 || i >= width || j >= height) return;
    const n = (j * width + i) * 4;
    bgra[n] = border ? 255 : 150;
    bgra[n + 1] = border ? 255 : 0;
    bgra[n + 2] = bgra[n + 3] = 255;
  };
  // Corner marks avoid drawing a cross that resembles an add icon.
  for (const sx of [-1, 1]) for (const sy of [-1, 1]) {
    for (let a = 28; a <= 46; a++) for (let b = -3; b <= 3; b++) {
      const border = Math.abs(b) > 1;
      paint(x + sx * a, y + sy * (44 + b), border);
      paint(x + sx * (44 + b), y + sy * a, border);
    }
  }
  return bgra;
}

export function targetDetail(native: typeof import("electron").nativeImage,
    view: DesktopObservation, point: readonly number[], context = false) {
  const [x, y] = point;
  const active = view.layout.displays[0];
  if (!active?.available || active.role !== "main") return;
  const [left, top, width, height] = active.imageRect;
  const area = detailArea([width, height], [x - left, y - top], context);
  if (!area || !view.current()) return;
  area.x += left;
  area.y += top;
  const image = native.createFromDataURL(view.image);
  const size = image.getSize();
  if (image.isEmpty() || size.width !== view.layout.size[0] || size.height !== view.layout.size[1]) return;
  const zoom = Math.max(2, Math.round(1040 / Math.max(208, area.width)));
  const magnified = image.crop(area).resize({ width: area.width * zoom, height: area.height * zoom, quality: "best" });
  const dims = magnified.getSize();
  if (dims.width !== area.width * zoom || dims.height !== area.height * zoom) return;
  const marked = markDetail({ ...dims, bgra: magnified.toBitmap({ scaleFactor: 1 }) },
    (x - area.x) * zoom + Math.floor(zoom / 2), (y - area.y) * zoom + Math.floor(zoom / 2));
  if (!marked) return;
  const data = native.createFromBitmap(marked, dims).toJPEG(86);
  return data.length && data.length <= 192000 ? data.toString("base64") : undefined;
}
