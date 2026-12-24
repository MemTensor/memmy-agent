import type { DesktopObservation } from "./desktop-vision.js";
import { sameVideoDesktop } from "./desktop-picture.js";

// Private samples are only for choosing a few *past* images. Coarse
// comparisons never validate a command, an OCR hint or a reused proposal.
export type Sample = { pixels: Uint8Array; preview(): string | undefined };
export type ScreenChange = { readonly image: string; readonly beforeMs: number };

export function samplePixels(bitmap: Buffer, width: number, height: number) {
  if (bitmap.length !== width * height * 4 || !width || !height) return;
  const stride = Math.max(1, Math.floor(Math.max(width, height) / 180));
  const pixels = new Uint8Array(Math.ceil(width / stride) * Math.ceil(height / stride) * 3);
  let at = 0;
  for (let y = 0; y < height; y += stride) {
    for (let x = 0; x < width; x += stride) {
      const src = (y * width + x) * 4;
      pixels[at++] = bitmap[src];
      pixels[at++] = bitmap[src + 1];
      pixels[at++] = bitmap[src + 2];
    }
  }
  return pixels;
}

function changed(a: Uint8Array, b: Uint8Array) {
  if (!a.length || a.length !== b.length) return false;
  // Ignore noise from JPEG and local blinking cursors. A transient
  // screen with roughly 0.3% visibly different pixels is worth keeping.
  const enough = Math.ceil(a.length * .001);
  let count = 0;
  for (let i = 0; i < a.length; i += 3) {
    if ((Math.abs(a[i] - b[i]) > 32 || Math.abs(a[i+1] - b[i+1]) > 32 ||
        Math.abs(a[i+2] - b[i+2]) > 32) && ++count >= enough) return true;
  }
  return false;
}

function idle(view: DesktopObservation) {
  return !view.inspection && view.current() &&
    view.boundary?.inputRevision != null && view.boundary.buttonsDown === false && view.boundary.keysDown === false;
}

function at(view: DesktopObservation) {
  return view.layout.displays.find(tile => tile.displayID === view.layout.activeDisplayID)?.captureTime;
}

type Saved = { image: string; at: number; pixels: Uint8Array };

// Capture during one in-flight stateless decision and any wait it requests.
// Share a short-lived set of selected images with the next decisions and
// the independent reviewer. Never block input or write to the journal.
export class ScreenChanges {
  private saved: Saved[] = [];
  private last?: Uint8Array;
  private start?: DesktopObservation;
  private stop?: () => void;
  private recent?: { images: readonly { image: string; at: number }[]; remaining: number };

  begin(view: DesktopObservation) {
    this.reset();
    if (view.sampleDuringDecision && view.smallPicture && idle(view)) this.start = view;
    else this.recent = undefined;
  }
  private compatible(view: DesktopObservation) {
    const first = this.start;
    return first && idle(first) && idle(view) &&
      !!first.hostWindowIncluded === !!view.hostWindowIncluded &&
      first.boundary?.inputRevision === view.boundary?.inputRevision &&
      first.layout.generation === view.layout.generation && first.layout.activeDisplayID === view.layout.activeDisplayID &&
      sameVideoDesktop(first.layout, view.layout);
  }

  watch(signal: AbortSignal, continuous = false) {
    this.suspend();
    const origin = this.start;
    if (!origin?.sampleDuringDecision || !origin.smallPicture || signal.aborted) return;
    const reader = new AbortController();
    let timer: NodeJS.Timeout | undefined, reads = 0, quiet = 0;
    const close = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      if (this.stop === close) this.stop = undefined;
      reader.abort();
    };
    const cancel = () => this.clear();
    const schedule = (ms: number) => {
      timer = setTimeout(() => void read().catch(() => {
        if (this.stop === close) this.clear();
      }), ms);
      timer.unref?.();
    };
    const read = async () => {
      if (this.stop !== close || signal.aborted || !origin.current()) return;
      const view = await origin.sampleDuringDecision?.(reader.signal);
      if (this.stop !== close || signal.aborted) return;
      if (!view || !this.compatible(view)) return this.clear();
      this.last ??= origin.smallPicture?.()?.pixels;
      const next = view.smallPicture?.();
      const time = at(view);
      if (!this.last || !next || time == null || this.last.length !== next.pixels.length) return this.clear();
      quiet++;
      if (changed(this.last, next.pixels) && time > (this.saved.at(-1)?.at ?? at(origin) ?? Infinity)) {
        const image = next.preview();
        if (image) {
          quiet = 0;
          this.last = next.pixels;
          this.saved.push({ image, at: time, pixels: next.pixels });
          // Preserve both ends of a change and space out the interior.
          if (this.saved.length > 5) {
            let index = 1;
            for (let i = 2; i < this.saved.length - 1; i++)
              if (this.saved[i+1].at - this.saved[i-1].at < this.saved[index+1].at - this.saved[index-1].at) index = i;
            this.saved.splice(index, 1);
          }
        }
      }
      if (++reads >= 12 || (!continuous && quiet >= 2)) return close();
      schedule(quiet ? 440 : 210);
    };
    this.stop = close;
    signal.addEventListener("abort", cancel, { once: true });
    schedule(continuous ? 190 : 300);
  }
  suspend() { this.stop?.(); }
  private reset() {
    this.suspend();
    this.start = undefined;
    this.saved = [];
    this.last = undefined;
  }
  clear() {
    this.reset();
    this.recent = undefined;
  }
  take(current: DesktopObservation): ScreenChange[] | undefined {
    this.suspend();
    try {
      const time = at(current);
      if (!this.start || !this.compatible(current) || time == null || time < (at(this.start) ?? Infinity)) {
        this.recent = undefined;
        return;
      }
      if (this.saved.length) {
        const latest = current.smallPicture?.();
        if (!latest || time <= this.saved.at(-1)!.at) {
          this.recent = undefined;
          return;
        }
        // A simple refresh from A to B is already visible in the final
        // frame. Only send a past state that would otherwise be missing.
        if (!changed(this.saved.at(-1)!.pixels, latest.pixels)) this.saved.pop();
        if (this.saved.length) this.recent = {
          images: this.saved.map(({ image, at }) => ({ image, at })), remaining: 4,
        };
      }
      const saved = this.recent;
      if (!saved) return;
      if (--saved.remaining === 0) this.recent = undefined;
      return saved.images.map(row => ({
        image: row.image, beforeMs: Math.max(1, Math.round(time - row.at)),
      }));
    } finally {
      this.reset();
    }
  }
}
