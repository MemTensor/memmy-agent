type Point = readonly [number, number];
type Box = readonly [number, number, number, number];

export type DesktopDisplayFrame = {
  displayID: number;
  bounds: Box;
  size: Point;
  jpeg?: string;
  // Native monotonic milliseconds, shared with DesktopFrame.captureTime.
  captureTime?: number;
};

export type LauncherItem = { name: string; x: number; y: number };

export type ControlHint = { kind: "editor" | "toggle" | "button"; bounds: Box };
export type DesktopFrame = {
  topology?: number;
  controlHints?: readonly ControlHint[];
  keyboardFocus?: { kind: "editor" | "control" | "other"; bounds: Box; windowOnly?: true };
  titleCenters?: readonly Point[];
  hostWindowIncluded?: boolean;
  inspection?: boolean;
  launcherItems?: readonly LauncherItem[];
  inputRevision?: number;
  buttonsDown?: boolean;
  keysDown?: boolean;
  activeDisplayID: number;
  cursorDisplayID?: number;
  cursorPosition?: Point;
  generation: number;
  revision: number;
  captureTime: number;
  displays: readonly DesktopDisplayFrame[];
};

export type DesktopPictureDisplay = {
  displayID: number;
  bounds: Box;
  imageRect: Box;
  role: "main" | "thumbnail" | "screen";
  available: boolean;
  captureTime?: number;
};

export type DesktopPictureLayout = Readonly<{
  topology?: number;
  activeDisplayID: number;
  cursorDisplayID?: number;
  cursorPosition?: Point;
  generation: number;
  revision: number;
  captureTime: number;
  size: Point;
  displays: readonly DesktopPictureDisplay[];
}>;

type Raster = {
  // Resize returns tightly packed BGRA. Encode returns the JPEG's base64 body.
  resize(jpeg: Buffer, width: number, height: number): Buffer | undefined;
  encode(bgra: Buffer, width: number, height: number): string | undefined;
};

const ordinaryEdge = 1280;
const thumbnailEdge = 144;
const separator = 8;

function fit([width, height]: Point, [x, y, maxWidth, maxHeight]: Box): Box {
  const scale = Math.min(1, maxWidth / width, maxHeight / height);
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  return [x + Math.floor((maxWidth - w) / 2), y + Math.floor((maxHeight - h) / 2), w, h];
}

function validDisplay(display: DesktopDisplayFrame) {
  const [x, y, width, height] = display.bounds;
  return Number.isSafeInteger(display.displayID) && display.displayID > 0 &&
    Number.isFinite(x + width) && Number.isFinite(y + height) && width > 0 && height > 0 &&
    display.size.every(side => Number.isSafeInteger(side) && side > 0);
}

// Keep every physical display in the same video pixels when the primary
// capture changes. Map shared edges together, including signed origins and
// gaps. Even dimensions prevent H.264 padding from changing the grid.
function displayCanvas(displays: readonly DesktopDisplayFrame[]) {
  const left = Math.min(...displays.map(d => d.bounds[0]));
  const top = Math.min(...displays.map(d => d.bounds[1]));
  const w = Math.max(...displays.map(d => d.bounds[0] + d.bounds[2])) - left;
  const h = Math.max(...displays.map(d => d.bounds[1] + d.bounds[3])) - top;
  const scale = Math.min(1, 2048 / Math.max(w, h), Math.sqrt(1920 * 1080 / (w * h)),
    1280 / Math.max(...displays.map(d => Math.max(d.bounds[2], d.bounds[3]))));
  const width = 2 * Math.ceil(w * scale / 2), height = 2 * Math.ceil(h * scale / 2);
  const x = (v: number) => Math.round((v - left) * (width / w));
  const y = (v: number) => Math.round((v - top) * (height / h));
  return {
    width, height,
    rect({bounds: [l, t, width, height]}: DesktopDisplayFrame): Box {
      return [x(l), y(t), x(l + width) - x(l), y(t + height) - y(t)];
    },
  };
}

// A display handoff may invalidate the local frame number. Only an
// unchanged, fully captured desktop can keep its video coordinates.
export function sameVideoDesktop(a: DesktopPictureLayout, b: DesktopPictureLayout) {
  if (a.size.some((n,i) => n !== b.size[i])) return false;
  if (a.topology == null || b.topology == null)
    return a.topology === b.topology && a.generation === b.generation && a.activeDisplayID === b.activeDisplayID;
  return a.topology === b.topology && a.displays.length === b.displays.length && a.displays.every(d => {
    const other = b.displays.find(tile => tile.displayID === d.displayID);
    return d.available && other?.available && d.bounds.every((n,i) => n === other.bounds[i]) &&
      d.imageRect.every((n,i) => n === other.imageRect[i]);
  });
}

export function desktopPicture(frame: DesktopFrame, raster: Raster):
  { image: string; layout: DesktopPictureLayout } | undefined {
  const { activeDisplayID, cursorDisplayID, cursorPosition, generation, revision, captureTime } = frame;
  // Inspect uses an independently captured full display. No upsampling
  // and no crop: the thumbnail strip stays outside the active picture.
  const imageEdge = frame.inspection ? 2048 : ordinaryEdge;
  const displays = frame.displays;
  const active = displays.find(display => display.displayID === activeDisplayID);
  if (!active || displays.length > imageEdge || !displays.every(validDisplay) ||
      new Set(displays.map(display => display.displayID)).size !== displays.length ||
      !Number.isFinite(captureTime) || captureTime <= 0) return;
  const [sourceWidth, sourceHeight] = active.size;
  const right = sourceWidth >= sourceHeight;
  const strip = displays.length > 1 ? thumbnailEdge + separator : 0;
  const [, , mainWidth, mainHeight] = fit(active.size, [0, 0,
    imageEdge - (right ? strip : 0), imageEdge - (right ? 0 : strip),
  ]);
  const canvas = frame.topology != null && displays.length > 1 ? displayCanvas(displays) : undefined;
  const width = canvas?.width ?? (right ? mainWidth + strip : Math.max(mainWidth, displays.length));
  const height = canvas?.height ?? (right ? Math.max(mainHeight, displays.length) : mainHeight + strip);
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) return;
  const bgra = Buffer.alloc(width * height * 4, Buffer.from([18, 18, 18, 255]));
  const tiles: DesktopPictureDisplay[] = [];

  function paint(display: DesktopDisplayFrame, imageRect: Box, role: DesktopPictureDisplay["role"]) {
    const [x, y, w, h] = imageRect;
    const time = display.captureTime;
    // The native source omits stale JPEGs. Never re-attach an older picture
    // from the previous layout, even if its dimensions would still fit.
    const bitmap = display.jpeg && time != null && Number.isFinite(time) && time > 0 && time <= captureTime
      ? raster.resize(Buffer.from(display.jpeg, "base64"), w, h)
      : undefined;
    const available = bitmap?.length === w * h * 4;
    if (available && bitmap) {
      for (let row = 0; row < h; row++) {
        bitmap.copy(bgra, ((y + row) * width + x) * 4, row * w * 4, (row + 1) * w * 4);
      }
    }
    if (role === "thumbnail" && display.displayID === cursorDisplayID) {
      const red = Buffer.from([45, 56, 244, 255]);
      const border = Math.min(3, Math.ceil(Math.min(w, h) / 2));
      for (let row = 0; row < h; row++) {
        const start = ((y + row) * width + x) * 4;
        if (row < border || row >= h - border) {
          bgra.fill(red, start, start + w * 4);
        } else {
          bgra.fill(red, start, start + border * 4);
          bgra.fill(red, start + (w - border) * 4, start + w * 4);
        }
      }
    }
    tiles.push({ displayID: display.displayID, bounds: [...display.bounds], imageRect, role, available,
      ...(available ? { captureTime: time } : {}) });
  }

  if (canvas) {
    for (const display of [active, ...displays.filter(d => d !== active)]) {
      const rect = canvas.rect(display);
      if (rect[2] <= 0 || rect[3] <= 0 || !display.captureTime || captureTime - display.captureTime > 2500) return;
      paint(display, rect, display === active ? "main" : "screen");
    }
    if (tiles.some(t => !t.available)) return;
  } else paint(active, [0, 0, mainWidth, mainHeight], "main");
  if (!canvas && strip) {
    const along = right ? height : width;
    const gap = Math.min(separator, Math.floor((along - displays.length) / (displays.length - 1)));
    const slot = Math.floor((along - gap * (displays.length - 1)) / displays.length);
    displays.forEach((display, index) => {
      const start = index * (slot + gap);
      const box: Box = right
        ? [mainWidth + separator, start, thumbnailEdge, slot]
        : [start, mainHeight + separator, slot, thumbnailEdge];
      paint(display, fit(display.size, box), "thumbnail");
    });
  }
  if (!tiles[0].available) return;
  const jpeg = raster.encode(bgra, width, height);
  if (!jpeg) return;
  const cursor = displays.find(display => display.displayID === cursorDisplayID);
  return {
    image: "data:image/jpeg;base64," + jpeg,
    layout: {
      ...(frame.topology != null && (canvas || displays.length === 1) && { topology: frame.topology }),
      activeDisplayID, cursorDisplayID, generation, revision, captureTime, size: [width, height], displays: tiles,
      ...(cursor && cursorPosition && inside(cursorPosition, cursor.bounds) ? { cursorPosition } : {}),
    },
  };
}

function inside([x, y]: Point, [left, top, width, height]: Box) {
  return x >= left && x - left < width && y >= top && y - top < height;
}

// Project only AX-confirmed, visible launcher centres into the main picture.
// Keep global points and the thumbnail coordinate system out of the prompt.
export function launcherPixels(layout: DesktopPictureLayout, items: readonly LauncherItem[] = []) {
  const tile = layout.displays.find(d => d.role === "main" && d.displayID === layout.activeDisplayID);
  if (!tile?.available) return [];
  const [l, t, width, height] = tile.bounds;
  const [left, top, w, h] = tile.imageRect;
  return items.filter(({ x, y }) => inside([x, y], tile.bounds)).map(({ name, x, y }) => ({
    name, x: left + Math.min(w - 1, Math.round((x - l) * w / width)),
    y: top + Math.min(h - 1, Math.round((y - t) * h / height)),
  }));
}

// Native controls can straddle displays. Use only the visible part on
// the current main tile. The point identifies its owning display.
export function controlPixels(layout: DesktopPictureLayout, bounds: Box, point: Point) {
  const tile = layout.displays.find(d => d.role === "main" && d.displayID === layout.activeDisplayID);
  return controlOnTile(tile, bounds, point);
}

function controlOnTile(tile: DesktopPictureDisplay | undefined, bounds: Box, point: Point) {
  if (!tile?.available || !bounds.every(Number.isFinite) || !inside(point, bounds) || !inside(point, tile.bounds)) return;
  const [x, y, width, height] = bounds;
  const [l, t, w, h] = tile.bounds;
  const [left, top, pw, ph] = tile.imageRect;
  const x1 = left + Math.max(0, Math.ceil((x - l) * pw / w));
  const y1 = top + Math.max(0, Math.ceil((y - t) * ph / h));
  const x2 = left + Math.min(pw, Math.ceil((x + width - l) * pw / w)) - 1;
  const y2 = top + Math.min(ph, Math.ceil((y + height - t) * ph / h)) - 1;
  if (x1 <= x2 && y1 <= y2) return [x1, y1, x2, y2] as const;
}

export const scrollPanePixels = controlPixels;

// Match event positions in global logical points, never on the scaled
// image grid. A visual reference can map to neighbouring raster pixels.
export function nearPointer(a: Point, b: Point) {
  return Math.hypot(a[0] - b[0], a[1] - b[1]) <= 2;
}

export function pointerPixels(view?: { layout: DesktopPictureLayout }) {
  const layout = view?.layout;
  if (!layout?.cursorPosition) return;
  const tile = layout.displays.find(d => d.role !== "thumbnail" && d.displayID === layout.cursorDisplayID);
  if (!tile?.available) return;
  const [left, top, width, height] = tile.bounds;
  const [x, y] = layout.cursorPosition;
  if (x < left || x >= left + width || y < top || y >= top + height) return;
  const px = tile.imageRect[0] + Math.floor((x - left) * tile.imageRect[2] / width);
  const py = tile.imageRect[1] + Math.floor((y - top) * tile.imageRect[3] / height);
  return { x: px, y: py };
}

function containsControl([, cx, cy, w, h]: readonly [unknown, number, number, number, number, ...unknown[]],
    [x, y]: Point) {
  const left = cx - Math.floor(w / 2), top = cy - Math.floor(h / 2);
  return x >= left && x < left + w && y >= top && y < top + h;
}

type ContactView = { layout: DesktopPictureLayout; controlHints?: ReturnType<typeof controlHintsInPixels> };

// A movement and a subsequent proposal can be independently quantised.
// Check both in their original geometry against the observed landing.
// Never snap the final command to the preparatory point. A change in
// control membership requires another reading even at a shared edge.
export function samePointerContact(before: ContactView, now: ContactView, origin: Point, proposal: Point) {
  const cursor = now.layout.cursorPosition;
  const start = desktopPictureTarget(before.layout, now.layout, origin);
  const end = desktopPictureTarget(before.layout, now.layout, proposal);
  if (!cursor || start?.kind !== "point" || end?.kind !== "point" ||
      start.displayID !== now.layout.cursorDisplayID || end.displayID !== start.displayID ||
      !nearPointer(start.point, cursor) || !nearPointer(end.point, cursor) || !nearPointer(start.point, end.point)) return false;
  if (origin[0] === proposal[0] && origin[1] === proposal[1]) return true;
  for (const view of [before, now]) {
    if (view.controlHints?.some(row => containsControl(row, origin) !== containsControl(row, proposal))) return false;
  }
  return true;
}

// Observation metadata belongs to model context only. The command
// decoder consumes the coordinates above, including for relative moves.
export function pointerObservation(view: {
  layout: DesktopPictureLayout; controlHints?: ReturnType<typeof controlHintsInPixels>;
}): { x: number; y: number; inside?: ReturnType<typeof controlHintsInPixels> } | undefined {
  const point = pointerPixels(view);
  if (!point) return;
  // A control rectangle describes geometry only. Preserve all overlaps.
  const inside = view.controlHints?.filter(row => containsControl(row, [point.x, point.y]));
  return inside?.length ? { ...point, inside } : point;
}

export function keyboardFocusPixels(layout: DesktopPictureLayout, focus?: DesktopFrame["keyboardFocus"]) {
  if (!focus) return;
  const [x, y, w, h] = focus.bounds;
  const center: Point = [x + w / 2, y + h / 2];
  const tile = layout.displays.find(d => inside(center, d.bounds) &&
    (d.role === "main" || (layout.topology != null && d.role === "screen")));
  const rect = controlOnTile(tile, focus.bounds, center);
  if (rect) return { kind: focus.kind, rect, ...(focus.kind === "other" && focus.windowOnly && { windowOnly: true as const }) };
}

// Like pointerPixels these are image-space observations, never handles.
// Include only geometry belonging to the main picture, with the visible
// center computed on this exact pixel grid, independent of Retina scale.
export function controlHintsInPixels(layout: DesktopPictureLayout, hints?: readonly ControlHint[]) {
  if (!hints?.length) return;
  const result = hints.flatMap(({ kind, bounds }) => {
    const [x, y, w, h] = bounds;
    const rect = controlPixels(layout, bounds, [x + w / 2, y + h / 2]);
    if (!rect) return [];
    const [l, t, r, b] = rect;
    return [[kind, Math.round((l + r) / 2), Math.round((t + b) / 2), r - l + 1, b - t + 1] as const];
  });
  // A native tree can retain its traversal order after items move.
  // Number the hints in picture order, keeping each original point intact.
  result.sort((a, b) => a[2] - b[2] || a[1] - b[1]);
  return result.length ? result : undefined;
}

// Vision points are normalized to the captured main tile. They never refer
// to the global display origin or to preview pixels in the composite.
export function titlePixels(layout: DesktopPictureLayout, points: readonly Point[]) {
  const main = layout.displays.find(tile => tile.role === "main" && tile.displayID === layout.activeDisplayID);
  if (!main?.available) return;
  const [left, top, width, height] = main.imageRect;
  if (width < 1 || height < 1 || points.some(([x, y]) => !(x >= 0 && x < 1 && y >= 0 && y < 1))) return;
  return points.map(([x, y]) => ({ x: left + Math.floor(x * width), y: top + Math.floor(y * height) }));
}

export function desktopDisplayAt(layout: DesktopPictureLayout, point: Point) {
  return layout.displays.find(display => inside(point, display.bounds))?.displayID;
}

export function desktopPictureImagePoint(layout: DesktopPictureLayout, [x, y]: Point): Point | undefined {
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1000 || y < 0 || y > 1000) return;
  return [x * (layout.size[0] - 1) / 1000, y * (layout.size[1] - 1) / 1000];
}

export function desktopPictureTarget(layout: DesktopPictureLayout, current: DesktopPictureLayout, point: Point):
  { kind: "point"; displayID: number; point: Point } | { kind: "peek"; displayID: number } | undefined {
  if (layout.topology !== current.topology || layout.generation !== current.generation || layout.revision > current.revision ||
      layout.captureTime > current.captureTime || layout.activeDisplayID !== current.activeDisplayID ||
      layout.size.some((side, i) => side !== current.size[i])) return;
  const tile = layout.displays.find(display => inside(point, display.imageRect));
  if (!tile) return;
  const live = current.displays.find(display => display.displayID === tile.displayID && display.role === tile.role);
  if (!live || tile.bounds.some((value, i) => value !== live.bounds[i]) ||
      tile.imageRect.some((value, i) => value !== live.imageRect[i])) return;
  const { displayID, bounds: [x, y, width, height], imageRect: [left, top, w, h] } = tile;
  // A gray preview is still a display selector. Its pixels cannot be input.
  if (tile.role === "thumbnail") return { kind: "peek", displayID };
  if (!tile.available || !live.available) return;
  return { kind: "point", displayID, point: [x + (point[0] - left) * width / w, y + (point[1] - top) * height / h] };
}

export function desktopPointInWindow(point: Point, bounds: Box): Point | undefined {
  if (!inside(point, bounds)) return;
  return [point[0] - bounds[0], point[1] - bounds[1]];
}
