import { type Frame, sameWindow } from "./contract.js";

type Capture = { frame: Frame; jpeg: Buffer };
type Sink = (picture: Capture) => void;

// A length-prefixed video pipe is independent of the helper's JSON control
// pipe. Decode incrementally so multiple buffers or a split header cannot
// reorder pictures. One incomplete frame, at most 2 MB plus its JSON header.
export class PictureReader {
  private prefix = Buffer.alloc(8);
  private header = 0;
  private packet?: Buffer;
  private at = 0;
  private failed = false;

  constructor(
    private parse: (data: unknown) => Frame | undefined,
    private receive: Sink,
  ) {}

  push(bytes: Buffer) {
    if (this.failed) return false;
    try {
      let offset = 0;
      while (offset < bytes.length) {
        const target = this.packet ?? this.prefix;
        const n = bytes.copy(target, this.at, offset, offset + target.length - this.at);
        offset += n;
        this.at += n;
        if (this.at !== target.length) continue;
        this.at = 0;
        if (!this.packet) {
          this.header = this.prefix.readUInt32BE(0);
          const length = this.prefix.readUInt32BE(4);
          if (this.header < 2 || this.header > 4096 || length < 4 || length >= 2_000_000)
            throw Error("Invalid picture size");
          this.packet = Buffer.alloc(this.header + length);
          continue;
        }
        this.packet = undefined;
        const frame = this.parse(JSON.parse(target.toString("utf8", 0, this.header)));
        const jpeg = target.subarray(this.header);
        if (
          !frame || frame.generation == null || !frame.revision || frame.capturedAt == null ||
          !frame.captureTime || !frame.pictureSize || frame.jpeg != null ||
          frame.capturedAt > frame.time + 0.05 || (frame.retiredCaptureTime ?? 0) >= frame.captureTime ||
          jpeg.readUInt16BE(0) !== 0xffd8 || jpeg.readUInt16BE(jpeg.length - 2) !== 0xffd9
        ) throw Error("Invalid picture");
        this.receive({ frame, jpeg });
      }
      return true;
    } catch {
      this.failed = true;
      this.packet = undefined;
      return false;
    }
  }
}

function belongs(expected: Frame, frame: Frame) {
  return expected.generation != null && expected.generation === frame.generation && sameWindow(expected, frame);
}

// The helper can be streaming while another task is consuming a model
// response. Keep only the newest picture of the approved capture generation.
// Never move a JPEG to another capture ID, even if the AX tree is unchanged.
export class VideoTrack {
  private target?: Frame;
  private latest?: Capture;
  private deliveryMs = 1000 / 30;
  private waiting = new Set<(invalidate: boolean) => void>();
  private wake(invalidate = false) {
    for (const done of this.waiting) done(invalidate);
  }
  bind(frame?: Frame, deliveryFPS = 30) {
    if (!frame || !this.target || !belongs(this.target, frame)) {
      this.target = frame;
      this.latest = undefined;
      // An older helper omits the rate. A slow display must never extend
      // the single-packet wait beyond the existing freshness window.
      this.deliveryMs = Number.isInteger(deliveryFPS) && deliveryFPS >= 1 && deliveryFPS <= 60
        ? Math.min(120, 1000 / deliveryFPS) : 1000 / 30;
      this.wake(true);
    }
  }
  get active() {
    return !!this.target;
  }
  receive(picture: Capture) {
    const { frame } = picture, old = this.latest?.frame;
    if (!this.target || !belongs(this.target, frame) ||
        (old && ((frame.capturedAt ?? 0) <= (old.capturedAt ?? 0) ||
          (frame.captureTime ?? 0) <= (old.captureTime ?? 0) ||
          (frame.revision ?? 0) < (old.revision ?? 0)))) return;
    this.latest = picture;
    this.wake();
  }
  private match(sample: Frame, after: number) {
    const next = this.latest;
    if (!next || !belongs(sample, next.frame)) return;
    const { frame, jpeg } = next;
    if (
      !sample.revision || !sample.captureTime || sample.capturedAt == null ||
      !frame.revision || !frame.captureTime || frame.capturedAt == null ||
      frame.capturedAt <= after || frame.capturedAt < sample.capturedAt ||
      frame.captureTime < sample.captureTime || frame.revision < sample.revision ||
      frame.captureTime <= (sample.retiredCaptureTime ?? 0)
    ) return;
    // Synchronous metadata can include a more recent input boundary for
    // precisely the same pixels. Do not replace it with the encoder's copy.
    const identical = sample.capturedAt === frame.capturedAt && sample.revision === frame.revision &&
      sample.captureTime === frame.captureTime;
    if (!identical && (frame.capturedAt === sample.capturedAt || frame.captureTime === sample.captureTime ||
        (frame.inputRevision ?? 0) < (sample.inputRevision ?? 0) || frame.time < sample.time)) return;
    return {
      ...(identical ? sample : frame), pictureSize: frame.pictureSize,
      ...(frame.inspectionSize && { inspectionSize: frame.inspectionSize }), jpeg: jpeg.toString("base64"),
    };
  }
  async sample(sample: Frame, after = -Infinity): Promise<Frame | undefined> {
    if (!this.target || !belongs(this.target, sample) || sample.capturedAt == null || !sample.captureTime) return;
    const picture = this.match(sample, after);
    if (picture) return picture;
    // At most one delivery interval when an encoder is in flight. An idle
    // stream may not produce any more pixels. Its fallback is a fresh
    // native observation, never the last frame with a new timestamp.
    const age = Math.max(0, sample.time - sample.capturedAt);
    if (age > 0.12 || this.waiting.size >= 12) return;
    // An encoder working on a pre-boundary capture cannot make it newer.
    // Give the stream the remainder of its delivery interval, measured on the
    // helper's monotonic clock. The helper accepts live video during refresh.
    // An eligible capture still gets a full interval for its own encoder.
    const renew = sample.capturedAt <= after && after <= sample.time && !!sample.revision &&
      !sample.keysDown && !sample.buttonsDown;
    const wait = Math.ceil(this.deliveryMs - (renew ? age * 1000 : 0));
    if (wait <= 0) return;
    return new Promise<Frame | undefined>((resolve) => {
      const done = (invalidate: boolean) => {
        // The metadata pipe can overtake an older encode. Keep the original
        // deadline until a picture for this request arrives or the target changes.
        const matched = invalidate ? undefined : this.match(sample, after);
        if (!invalidate && !matched) return;
        this.waiting.delete(done);
        clearTimeout(timer);
        resolve(matched);
      };
      const timer = setTimeout(() => done(true), wait);
      this.waiting.add(done);
    });
  }
}
