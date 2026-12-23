import { createHash } from "node:crypto";
import { LiveInput } from "./audio-input.js";
import { ModelError } from "./error.js";

// One recognizer segment owns one uncommitted media item. The provider can
// receive authorized speech and previews as they arrive. Only the formal
// planner, after matching the sealed ID, can commit it and request a proposal.
export class TranscriptMedia {
  readonly input: LiveInput;
  private surface?: () => boolean;
  private pending?: { image: string; current(): boolean };
  private last?: { hash: string; at: number };
  private sealed = false;
  private started = false;
  frames = 0;

  constructor(
    ready: Promise<void>,
    private allowed: () => boolean,
    private audio: (chunk: Buffer) => void,
    private image: (image: string) => void,
    close: () => void,
    private readonly previewIntervalMs: number,
    private readonly previewLimit = 2,
  ) {
    this.input = new LiveInput(ready, chunk => {
      this.check();
      this.audio(chunk);
      this.started = true;
      this.publish();
    }, () => { this.pending = undefined; close(); });
  }

  check() {
    if (!this.allowed() || this.surface?.() === false) throw new ModelError("connection");
  }
  bindSurface(authorized: () => boolean) { this.surface ??= authorized; }
  push(chunk: Buffer) { this.input.push(chunk); }
  frame(image: string, current: () => boolean) {
    if (this.sealed || this.frames >= this.previewLimit || !this.surface || !current() || image.length > 2_700_100) return;
    this.pending = { image, current };
    try { this.publish(); } catch { this.discard(); }
  }

  private publish() {
    const pending = this.pending;
    if (!pending || !this.started || this.sealed) return;
    this.check();
    if (!pending.current()) { this.pending = undefined; return; }
    const at = performance.now();
    // Remaining audio packets flush the newest frame. Never run a timer
    // which could publish after mute, replacement or the final transcript.
    if (this.last && at - this.last.at < this.previewIntervalMs) return;
    this.pending = undefined;
    const hash = createHash("sha256").update(pending.image).digest("hex");
    if (hash === this.last?.hash) return;
    this.image(pending.image);
    this.last = { hash, at };
    this.frames++;
  }
  seal() {
    try {
      this.check();
      // The recognizer may have stopped sending PCM before the final screen
      // change. Flush only a due, still-current preview, without a late timer.
      this.publish();
      this.pending = undefined;
      this.sealed = true;
      return this.input.seal();
    } catch { this.discard(); }
  }
  discard() {
    this.sealed = true;
    this.pending = undefined;
    this.input.discard();
  }
}
