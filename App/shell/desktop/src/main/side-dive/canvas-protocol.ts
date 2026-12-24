import { z } from "zod";
import type { View } from "./contract.js";
import type { DesktopPictureLayout } from "./desktop-picture.js";

const coordinate = z.number().int().nonnegative().max(32768);
const dimension = coordinate.positive();
const fields = {
  canvas_id: z
    .string()
    .min(1)
    .max(256)
    .regex(/^[^\s\0]+$/u),
  origin: z.tuple([coordinate, coordinate]),
  size: z.tuple([dimension, dimension]),
  title: z
    .string()
    .max(360)
    .regex(/^[^\r\n\0]*$/u)
    .optional(),
};
export const canvasOpenStep = z.object({ op: z.literal("canvas"), ...fields }).strict();
export const canvasListStep = z.object({ op: z.literal("canvasList") }).strict();
export const canvasStep = z.discriminatedUnion("op", [canvasOpenStep, canvasListStep]);
export type CanvasStep = z.infer<typeof canvasStep>;
export type CanvasResult = {
  canvases?: { canvas_id: string; status: "open" | "closed" }[];
  code?: "too_many_canvases" | "execution_failed";
};
const wire = z.discriminatedUnion("type", [
  z.object({ type: z.literal("computer.canvas"), ...fields }).strict(),
  z.object({ type: z.literal("computer.canvas.list") }).strict(),
]);
export function parseCanvasCommand(value: unknown): CanvasStep {
  const command = wire.parse(value);
  if (command.type === "computer.canvas.list") return { op: "canvasList" };
  const { type: _, ...body } = command;
  return { op: "canvas", ...body };
}

// Window placement is relative to the approved picture. Do not treat model
// coordinates as global desktop coordinates or fall back to a different display.
export type CanvasViewGeometry = Pick<View, "rect" | "pictureSize" | "imageSize"> | DesktopPictureLayout;
export function canvasFrame(step: z.infer<typeof canvasOpenStep>, view: CanvasViewGeometry | undefined):
  { x: number; y: number; width: number; height: number } | undefined {
  if (!view) return;
  if ("displays" in view) {
    const [x, y] = step.origin;
    const tile = view.displays.find(({ imageRect: [l, t, w, h] }) =>
      x >= l && y >= t && x < l + w && y < t + h);
    if (!tile?.available || tile.role === "thumbnail") return;
    const [l, t, w, h] = tile.imageRect;
    // Fit oversized window requests to the originating display, even with negative desktop origins.
    const width = Math.min(w, step.size[0]), height = Math.min(h, step.size[1]);
    return canvasFrame({
      ...step, origin: [Math.min(x - l, w - width), Math.min(y - t, h - height)], size: [width, height],
    }, { rect: [...tile.bounds], imageSize: [w, h] });
  }
  const [w, h] = view.pictureSize ?? view.imageSize;
  const [left, top, width, height] = view.rect;
  const {
    origin: [x, y],
    size: [dx, dy],
  } = step;
  if (
    ![left, top, width, height, w, h].every(Number.isFinite) ||
    width <= 0 ||
    height <= 0 ||
    w <= 0 ||
    h <= 0 ||
    x + dx > w ||
    y + dy > h
  )
    return;
  const xs = (n: number) => Math.round(left + (n * width) / w);
  const ys = (n: number) => Math.round(top + (n * height) / h);
  const frame = { x: xs(x), y: ys(y), width: xs(x + dx) - xs(x), height: ys(y + dy) - ys(y) };
  if (frame.width > 0 && frame.height > 0 && Object.values(frame).every(Number.isSafeInteger)) return frame;
}

// This is a separate response limit from the number of local windows.
export function canvasListResult(entries: { canvasId: string; open: boolean }[]): CanvasResult {
  if (entries.length > 32) return { code: "too_many_canvases" };
  const canvases: NonNullable<CanvasResult["canvases"]> = entries.map(({ canvasId, open }) => ({
    canvas_id: canvasId,
    status: open ? "open" : "closed",
  }));
  canvases.sort((a, b) => (a.canvas_id < b.canvas_id ? -1 : a.canvas_id > b.canvas_id ? 1 : 0));
  return { canvases };
}
