import { colorAreas, paletteSamples, measureInk, type ColorArea, type Swatch } from "./color-areas.js";
import { nativeImage } from "electron";
import { setTimeout as wait } from "node:timers/promises";
import { controlHintsInPixels, desktopDisplayAt, desktopPicture, keyboardFocusPixels, launcherPixels, titlePixels, type LauncherItem, type DesktopPictureLayout } from "./desktop-picture.js";
import type { ScreenFeed, ShortcutHint, VisibleLine } from "./watch.js";
import { sideDiveDiagnostic } from "./diagnostics.js";
import { samplePixels, type Sample } from "./screen-changes.js";

const regularAttempts = 6;

export type DesktopObservation = {
  colorAreas?: readonly ColorArea[];
  swatches?: readonly Swatch[];
  textColours?(boxes: readonly import("./display-journal.js").VisibleTextBox[]): ReturnType<typeof measureInk>;
  keyboardFocus?: ReturnType<typeof keyboardFocusPixels>;
  /** Global desktop DIP for local reply avoidance only. */
  editorBounds?: readonly [number, number, number, number];
  controlHints?: ReturnType<typeof controlHintsInPixels>;
  titleMatches?: { title: string; centers: readonly { x: number; y: number }[] };
  hostWindowIncluded?: boolean;
  inspection?: boolean;
  image: string;
  shortcuts?(titles: readonly string[], signal: AbortSignal): Promise<readonly ShortcutHint[] | undefined>;
  readVisible?(): Promise<readonly VisibleLine[] | undefined>;
  readSmallText?(): Promise<readonly VisibleLine[] | undefined>;
  launcherItems?: readonly LauncherItem[];
  boundary?: { inputRevision?: number; buttonsDown?: boolean; keysDown?: boolean };
  layout: DesktopPictureLayout;
  current(): boolean;
  /** Optional low-priority, read-only observations while the operator is thinking. */
  sampleDuringDecision?(signal: AbortSignal): Promise<DesktopObservation | undefined>;
  smallPicture?(): Sample | undefined;
  unchanged?(other: DesktopObservation, points: readonly (readonly [number, number])[],
    options?: { compareResolutions: true }): boolean;
  currentLayout(): DesktopPictureLayout | undefined;
};

export function desktopVision(feed: ScreenFeed, active: () => boolean, pointer: () => [number, number]) {
  // Compare only the pixels under a proposed gesture. A repaint on another
  // monitor, a blinking clock or the voice indicator must not starve input.
  const rasters = new WeakMap<DesktopPictureLayout, Buffer>();
  let selected: number | undefined;
  let generation = 0;
  let reportedGeneration: number | undefined;
  let layout: DesktopPictureLayout | undefined;
  // The continuous voice sampler must not change the pixel scale of a
  // pending desktop command. Both lanes still share the display epoch.
  let detail: DesktopPictureLayout | undefined;
  let regular: DesktopPictureLayout | undefined;
  // Keep only the outcome of ordinary reads. A stream can stop producing
  // usable pixels even while macOS continues to report permission.
  let missedFrames: number | undefined;
  let pending: { inspect: boolean; expectedTitle?: string; afterMs?: number; result: Promise<DesktopObservation | undefined> } | undefined;

  // A planner can be awaiting the model, OCR or an input receipt. Keep
  // only its existing capture alive. No new frame, revision or authority
  // is issued. A stalled host still lets the native idle timer expire.
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  function executing(busy: boolean) {
    if (!busy || !active()) {
      if (heartbeat) clearInterval(heartbeat);
      heartbeat = undefined;
    } else if (feed.desktopRetain && !heartbeat) {
      heartbeat = setInterval(() => {
        if (!active()) return executing(false);
        if (layout) feed.desktopRetain?.(layout.generation);
      }, 2000);
      heartbeat.unref?.();
    }
  }

  function change(displayID?: number) {
    selected = displayID;
    generation++;
    layout = detail = regular = undefined;
    pending = undefined;
  }

  function sample(trace?: string, inspect = false, expectedTitle?: string, afterMs?: number,
      background?: AbortSignal): Promise<DesktopObservation | undefined> {
    if (!active() || !feed.desktopFrame || background?.aborted) return Promise.resolve(undefined);
    const started = generation;
    if (pending) {
      if (background) return Promise.resolve(undefined);
      if (pending.inspect === inspect && pending.expectedTitle === expectedTitle &&
          (afterMs == null || pending.afterMs === afterMs)) return pending.result;
      return pending.result.then(() => started === generation ? sample(trace, inspect, expectedTitle, afterMs) : undefined);
    }
    const requested = selected;
    let delivered = false;
    const run = (async (): Promise<DesktopObservation | undefined> => {
      const frame = afterMs != null
        ? await feed.desktopFrame?.(requested, undefined, trace, inspect, expectedTitle, afterMs)
        : inspect && expectedTitle
          ? await feed.desktopFrame?.(requested, undefined, trace, true, expectedTitle)
          : await feed.desktopFrame?.(requested, background, trace, inspect);
      if (!active() || started !== generation || background?.aborted) return;
      // A native inspection can fall back to an ordinary, fresh frame.
      // Keep that frame explicitly ordinary. Never substitute an inspection
      // for a regular voice sample or for normal-resolution preflight.
      if (!frame || (frame.inspection && !inspect) ||
          (requested != null && frame.activeDisplayID !== requested)) {
        if (!background) layout = undefined;
        return;
      }
      // Only the active display's capture clock can satisfy the input
      // boundary. A fresh thumbnail or different pixels cannot advance it.
      if (afterMs != null) {
        const captured = frame.displays.find(tile => tile.displayID === frame.activeDisplayID)?.captureTime;
        if (captured == null || captured <= afterMs) {
          layout = undefined;
          return;
        }
      }
      let main: Buffer | undefined;
      const picture = desktopPicture({ ...frame, cursorPosition: pointer() }, {
        resize(bytes, width, height) {
          const image = nativeImage.createFromBuffer(bytes);
          if (image.isEmpty()) return;
          const bitmap = image.resize({ width, height, quality: "good" }).toBitmap({ scaleFactor: 1 });
          main ??= bitmap;
          return bitmap;
        },
        encode(bytes, width, height) {
          const image = nativeImage.createFromBitmap(bytes, { width, height, scaleFactor: 1 });
          if (image.isEmpty()) return;
          for (const quality of [79, 58, 36, 20, 10]) {
            const jpeg = image.toJPEG(quality);
            if (jpeg.length <= (frame.topology != null ? 700_000 : 192_000)) return jpeg.toString("base64");
          }
        },
      });
      if (picture || !background) layout = picture?.layout;
      if (!picture) return;
      const observed = picture.layout;
      if (reportedGeneration !== observed.generation) {
        reportedGeneration = observed.generation;
        sideDiveDiagnostic("capture.desktop_ready", {
          generation: observed.generation, revision: observed.revision,
          imageWidth: observed.size[0], imageHeight: observed.size[1],
          screens: observed.displays.filter(d => d.available && d.role !== "thumbnail").length,
          hostWindowIncluded: frame.hostWindowIncluded === true,
        }, trace);
      }
      if (frame.inspection) detail = observed;
      else regular = observed;
      if (main) rasters.set(observed, main);
      const currentLayout = () => {
        if (!active() || started !== generation || !layout || layout.generation !== observed.generation ||
            layout.activeDisplayID !== observed.activeDisplayID) return;
        const cursorDisplay = selected == null ? desktopDisplayAt(layout, pointer()) : undefined;
        if (cursorDisplay != null && cursorDisplay !== layout.activeDisplayID) return;
        const matching = frame.inspection ? detail : regular;
        if (matching?.generation !== observed.generation || matching.activeDisplayID !== observed.activeDisplayID) return;
        return matching;
      };
      let samples: Swatch[] | undefined | null;
      let backdrop: ColorArea[] | undefined | null;
      const readSurfaces = () => {
        const tile = observed.displays[0];
        if (backdrop === undefined && main && tile.role === "main" && tile.available)
          backdrop = colorAreas(main, tile.imageRect, "surface") ?? null;
        return backdrop ?? undefined;
      };
      const centers = inspect && expectedTitle && frame.titleCenters
        ? titlePixels(observed, frame.titleCenters) : undefined;
      delivered = !!currentLayout();
      const keyboardFocus = keyboardFocusPixels(observed, frame.keyboardFocus);
      return {
        ...(expectedTitle && centers ? { titleMatches: { title: expectedTitle, centers } } : {}),
        image: picture.image, inspection: frame.inspection, hostWindowIncluded: frame.hostWindowIncluded,
        launcherItems: launcherPixels(observed, frame.launcherItems),
        keyboardFocus,
        editorBounds: keyboardFocus?.kind === "editor" ? frame.keyboardFocus?.bounds : undefined,
        controlHints: controlHintsInPixels(observed, frame.controlHints),
        async sampleDuringDecision(signal) {
          if (!currentLayout() || pending || signal.aborted) return;
          const read = sample(trace, false, undefined, undefined, signal);
          // Do not let a slow optional sampling request serialize the
          // mandatory foreground check before input.
          const detach = () => { if (pending?.result === read) pending = undefined; };
          signal.addEventListener("abort", detach, { once: true });
          try { return await read; } finally { signal.removeEventListener("abort", detach); }
        },
        smallPicture() {
          const tile = observed.displays[0];
          if (!main || tile?.role !== "main" || !tile.available || tile.displayID !== observed.activeDisplayID) return;
          const [, , width, height] = tile.imageRect;
          const pixels = samplePixels(main, width, height);
          if (!pixels) return;
          const bitmap = main;
          return { pixels, preview() {
            const image = nativeImage.createFromBitmap(bitmap, { width, height, scaleFactor: 1 });
            if (image.isEmpty()) return;
            const scale = Math.min(1, 624 / Math.max(width, height));
            const small = scale === 1 ? image : image.resize({
              width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), quality: "good",
            });
            const jpeg = small.toJPEG(67);
            if (jpeg.length && jpeg.length <= 80000) return "data:image/jpeg;base64," + jpeg.toString("base64");
          } };
        },
        textColours(boxes) {
          const tile = observed.displays[0];
          return main && tile.role === "main" && tile.available
            ? measureInk(main, tile.imageRect, readSurfaces(), boxes) : undefined;
        },
        get swatches() {
          const tile = observed.displays[0];
          if (samples === undefined && main && tile.role === "main" && tile.available)
            samples = paletteSamples(main, tile.imageRect) ?? null;
          return samples ?? undefined;
        },
        get colorAreas() {
          const tile = observed.displays[0];
          return main && tile.role === "main" && tile.available ? colorAreas(main, tile.imageRect) : undefined;
        },
        boundary: { inputRevision: frame.inputRevision, buttonsDown: frame.buttonsDown, keysDown: frame.keysDown },
        layout: observed,
        shortcuts: frame.keyboardFocus && feed.desktopShortcuts && (async (titles, signal) => {
          if (!currentLayout() || signal.aborted) return;
          const hints = await feed.desktopShortcuts?.(frame.generation, frame.revision, titles, signal);
          return currentLayout() && !signal.aborted ? hints : undefined;
        }),
        readSmallText: feed.desktopRead && !frame.inspection ? async () => {
          if (!currentLayout()) return;
          const lines = await feed.desktopRead?.(frame.generation, frame.revision, true);
          return currentLayout() ? lines : undefined;
        } : undefined,
        readVisible: feed.desktopRead && (async () => {
          if (!currentLayout()) return;
          const lines = await feed.desktopRead?.(frame.generation, frame.revision);
          return active() && started === generation ? lines : undefined;
        }),
        current: () => currentLayout() != null,
        currentLayout,
        unchanged(other, points, options) {
          if (!points.length) return true; // The helper checks the actual keyboard focus twice.
          const before = rasters.get(observed), after = rasters.get(other.layout);
          const source = observed.displays[0], next = other.layout.displays[0];
          if (!before || !after || !source || !next || source.displayID !== next.displayID ||
              observed.generation !== other.layout.generation ||
              source.bounds.some((value, index) => value !== next.bounds[index])) return false;
          if (!options?.compareResolutions &&
              source.imageRect.some((value, index) => value !== next.imageRect[index])) return false;
          const [left, top, nextWidth, nextHeight] = next.imageRect;
          const width = Math.min(source.imageRect[2], nextWidth);
          const height = Math.min(source.imageRect[3], nextHeight);
          function resize(buffer: Buffer, w: number, h: number) {
            if (w === width && h === height) return buffer;
            return nativeImage.createFromBitmap(buffer, { width: w, height: h, scaleFactor: 1 })
              .resize({ width, height, quality: "good" }).toBitmap({ scaleFactor: 1 });
          }
          const previous = resize(before, source.imageRect[2], source.imageRect[3]);
          const current = resize(after, nextWidth, nextHeight);
          if (previous.length !== width * height * 4 || current.length !== previous.length) return false;
          return points.every(([pictureX, pictureY]) => {
            const x = Math.round((pictureX - left) * width / nextWidth);
            const y = Math.round((pictureY - top) * height / nextHeight);
            let diff = 0, channels = 0;
            for (let row = Math.max(0, y - 12); row < Math.min(height, y + 13); row++) {
              const start = (row * width + Math.max(0, x - 12)) * 4;
              const end = (row * width + Math.min(width, x + 13)) * 4;
              for (let i = start; i < end; i += 4) {
                for (let j = i; j < i + 3; j++) diff += Math.abs(previous[j] - current[j]);
                channels += 3;
              }
            }
            return channels > 0 && diff <= 5 * channels;
          });
        },
      };
    })().finally(() => {
      if (pending?.result !== run) return;
      pending = undefined;
      if (!background && !inspect && afterMs == null && active())
        missedFrames = delivered ? 0 : (missedFrames ?? 0) + 1;
    });
    pending = { inspect, expectedTitle, afterMs, result: run };
    return run;
  }

  async function fresh(signal: AbortSignal, attempts: number, trace?: string, inspect = false, expectedTitle?: string, afterMs?: number) {
    if (!feed.desktopFrame) return;
    for (let attempt = 0; attempt < attempts && active() && !signal.aborted; attempt++) {
      const observation = await sample(trace, inspect, expectedTitle, afterMs);
      if (observation?.current()) return observation;
      if (attempt + 1 < attempts) await wait(100, undefined, { signal });
    }
  }

  return {
    sample,
    get captureStatus() {
      if (missedFrames === 0) return "verified" as const;
      if (missedFrames != null && missedFrames >= regularAttempts) return "unavailable" as const;
    },
    markUnavailable() { missedFrames = regularAttempts; },
    async next(signal: AbortSignal, trace: string, displayID?: number, inspect = false, expectedTitle?: string, afterMs?: number) {
      if (displayID != null && layout?.activeDisplayID !== displayID) change(displayID);
      // A voice refresh may have started before the previous gesture ended.
      if (pending) await pending.result;
      return fresh(signal, displayID == null ? regularAttempts : 12, trace, inspect, expectedTitle, afterMs);
    },
    followForeground(displayID: number, origin: DesktopObservation) {
      if (!origin.current() || origin.layout.activeDisplayID === displayID ||
          !origin.layout.displays.some(d => d.displayID === displayID)) return;
      // Invalidate pictures already in flight just as an explicit display
      // preview does. The next regular picture must be taken on this display.
      change(displayID);
    },
    followPointer() { if (selected != null) change(); },
    executing,
    reset() { executing(false); change(); feed.desktopStop?.(); },
  };
}
